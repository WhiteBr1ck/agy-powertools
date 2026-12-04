import { spawn, execFile } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { estimateModelContextWindow } from './model-context.mjs';
import { manageWorkerTermination } from './worker-process.mjs';

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 120_000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const SEMVER = /\b\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?\b/;
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const PERMISSION_ARGS = Object.freeze({
  'read-only': ['--permission-mode', 'plan', '--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit'],
  'workspace-write': ['--permission-mode', 'acceptEdits', '--disallowedTools', 'Bash'],
  'workspace-exec': ['--permission-mode', 'acceptEdits', '--permission-prompts', 'none'],
  'full-access': ['--dangerously-skip-permissions']
});
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const MAX_NDJSON_LINE = 16 * 1024 * 1024;
const MAX_DIAGNOSTIC = 4000;
let binaryCache;

export function isValidClaudeModel(model) {
  return typeof model === 'string' && model.length <= 200 && Boolean(model.trim())
    && !model.trimStart().startsWith('-') && !CONTROL_CHARS.test(model);
}

export function isValidClaudeEffort(effort) {
  return EFFORTS.includes(effort);
}

export function isValidClaudeSessionId(sessionId) {
  return typeof sessionId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(sessionId)
    && !CONTROL_CHARS.test(sessionId);
}

export function buildClaudeChildEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'NO_COLOR'].includes(key.toUpperCase())) delete env[key];
  }
  env.NO_COLOR = '1';
  return env;
}

export function clearClaudeCaches() {
  binaryCache = undefined;
}

function isRunnable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function claudeInvocation(binPath, env) {
  if (process.platform !== 'win32' || !/\.cmd$/i.test(binPath)) {
    return { command: binPath, prefixArgs: [], env };
  }
  // npm's batch shim points to a native executable in current packages and
  // cli.js in older packages. Run the entry directly with shell disabled.
  const npmPackage = join(dirname(binPath), 'node_modules', '@anthropic-ai', 'claude-code');
  const executable = join(npmPackage, 'bin', 'claude.exe');
  if (isRunnable(executable)) return { command: executable, prefixArgs: [], env };
  return {
    command: process.execPath,
    prefixArgs: [join(npmPackage, 'cli.js')],
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' }
  };
}

const unavailable = () => ({ available: false, path: '', version: '', source: '', fromPath: false });

export async function detectClaudeBinary({ home = homedir(), env = process.env, force = false } = {}) {
  const windows = process.platform === 'win32';
  const pathEnv = env.PATH ?? (windows ? Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] : '') ?? '';
  const appLocal = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const appRoaming = env.APPDATA || join(home, 'AppData', 'Roaming');
  const candidates = new Map();
  const addDirectory = (dir, fromPath) => {
    for (const name of (windows ? ['claude.exe', 'claude.cmd'] : ['claude'])) {
      const file = resolve(dir, name);
      if (!candidates.has(file)) candidates.set(file, fromPath);
    }
  };
  for (const directory of pathEnv.split(delimiter).filter(Boolean)) addDirectory(directory, true);
  addDirectory(join(home, '.local', 'bin'), false);
  if (windows) {
    addDirectory(join(appLocal, 'Microsoft', 'WinGet', 'Links'), false);
    addDirectory(join(appLocal, 'Programs', 'Claude'), false);
    addDirectory(join(appLocal, 'Claude'), false);
    addDirectory(appLocal, false);
    addDirectory(join(appRoaming, 'npm'), false);
    if (env.npm_config_prefix) addDirectory(env.npm_config_prefix, false);
  } else {
    addDirectory('/opt/homebrew/bin', false);
    addDirectory('/usr/local/bin', false);
  }

  const key = JSON.stringify([...candidates]);
  if (!force && binaryCache?.key === key && Date.now() < binaryCache.expiresAt) return binaryCache.result;
  const cache = { key, expiresAt: Date.now() + CACHE_TTL_MS };
  cache.result = (async () => {
    const childEnv = buildClaudeChildEnv(env);
    for (const [file, fromPath] of candidates) {
      if (!isRunnable(file)) continue;
      const { command, prefixArgs, env: invocationEnv } = claudeInvocation(file, childEnv);
      try {
        const { stdout } = await execFileAsync(command, [...prefixArgs, '--version'], {
          shell: false, windowsHide: true, env: invocationEnv, timeout: 2500, maxBuffer: 64 * 1024
        });
        const version = stdout.match(SEMVER)?.[0];
        if (version) return { available: true, path: file, version, source: 'claude-cli', fromPath };
      } catch {
        // A stale shim or a nonworking installation can precede a usable binary.
      }
    }
    return unavailable();
  })();
  binaryCache = cache;
  return cache.result;
}

export async function listClaudeModels({ home = homedir(), env = process.env, force = false } = {}) {
  const binary = await detectClaudeBinary({ home, env, force });
  const defaultModelIds = ['default', 'opus', 'sonnet', 'haiku'];
  let defaultModel = '';
  let defaultEffort = '';
  try {
    // Only project the model preferences. Never open authentication files.
    const preferences = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json'), 'utf8'));
    if (isValidClaudeModel(preferences?.model)) defaultModel = preferences.model.trim();
    if (isValidClaudeEffort(preferences?.effortLevel)) defaultEffort = preferences.effortLevel;
  } catch {
    // Settings are optional, and Claude may be replacing the file.
  }
  if (defaultModel && !defaultModelIds.includes(defaultModel)) defaultModelIds.push(defaultModel);
  const models = defaultModelIds.map(model => ({
    model,
    isDefault: model === 'default',
    supportedReasoningEfforts: [...EFFORTS]
  }));
  return { ...binary, defaultModel, defaultEffort, models };
}

export function buildClaudeResumeCommand(sessionId, { binPath, fromPath = true } = {}) {
  if (!isValidClaudeSessionId(sessionId)) return '';
  if (fromPath || !binPath || CONTROL_CHARS.test(binPath)) return `claude --resume ${sessionId}`;
  const command = process.platform === 'win32'
    ? `& '${binPath.replaceAll("'", "''")}'`
    : `'${binPath.replaceAll("'", "'\"'\"'")}'`;
  return `${command} --resume ${sessionId}`;
}

function claudeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function claudeUsage(raw) {
  const cachedInputTokens = raw?.cache_read_input_tokens || 0;
  const cacheCreationInputTokens = raw?.cache_creation_input_tokens || 0;
  const inputTokens = (raw?.input_tokens || 0) + cachedInputTokens + cacheCreationInputTokens;
  const outputTokens = raw?.output_tokens || 0;
  return { inputTokens, outputTokens, cachedInputTokens, cacheCreationInputTokens, totalTokens: inputTokens + outputTokens };
}

function combineClaudeUsage(entries) {
  const total = claudeUsage();
  for (const entry of entries) {
    for (const key of Object.keys(total)) total[key] += entry[key];
  }
  return total;
}

export async function runClaudeExec({
  binPath,
  fromPath = true,
  prompt,
  cwd = process.cwd(),
  permission = 'read-only',
  permissionCeiling = 'read-only',
  model = '',
  reasoningEffort = '',
  sessionId = '',
  ephemeral = false,
  timeoutMs = 120_000,
  idleTimeoutMs = 90_000,
  signal,
  env = process.env,
  now = Date.now,
  onProgress
} = {}) {
  if (typeof binPath !== 'string' || !binPath.trim() || CONTROL_CHARS.test(binPath)) {
    throw claudeError('claude-unavailable', 'Claude Code CLI path is required');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) throw claudeError('prompt-required', 'Prompt is required');
  if (model !== '' && !isValidClaudeModel(model)) throw claudeError('invalid-model', 'Invalid Claude model');
  if (reasoningEffort !== '' && !isValidClaudeEffort(reasoningEffort)) {
    throw claudeError('invalid-reasoning-effort', 'Invalid Claude reasoning effort');
  }
  if (sessionId !== '' && !isValidClaudeSessionId(sessionId)) {
    throw claudeError('invalid-session-id', 'Invalid Claude session ID');
  }
  if (typeof ephemeral !== 'boolean') throw claudeError('invalid-ephemeral', 'ephemeral must be a boolean');
  if (!Object.hasOwn(PERMISSION_ARGS, permission) || (permission === 'full-access' && permissionCeiling !== 'full-access')) {
    throw claudeError('unsupported-permission', 'Claude permission exceeds the permitted access');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
    throw claudeError('invalid-timeout', 'Claude timeouts must be positive numbers');
  }
  if (signal?.aborted) throw claudeError('ABORT_ERR', 'Claude execution aborted');

  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...PERMISSION_ARGS[permission]];
  if (model && model !== 'default') args.push('--model', model);
  if (reasoningEffort) args.push('--effort', reasoningEffort);
  if (sessionId) args.push('--resume', sessionId);
  if (ephemeral) args.push('--no-session-persistence');

  const { command, prefixArgs, env: childEnv } = claudeInvocation(binPath, buildClaudeChildEnv(env));
  const startedAt = now();
  const child = spawn(command, [...prefixArgs, ...args], {
    cwd, env: childEnv, shell: false, windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe']
  });
  return await new Promise((resolveExec, rejectExec) => {
    let buffer = '';
    let stderr = '';
    let failure;
    let finished = false;
    let result;
    let activeModel = model;
    let claudeSessionId = sessionId;
    let lastUsage = claudeUsage();
    let aggregateUsage = lastUsage;
    let partialOutputTokens = 0;
    let text = '';
    let firstOutputAt;
    let currentMessageId;
    let partialChars = 0;
    let nextPartialUpdateAt = startedAt;
    const perMessageUsage = new Map();
    const steps = [];
    const tools = new Map();
    const touched = new Set();
    let idleTimer;

    const snapshot = (phase, eventType) => {
      const modelUsage = result?.modelUsage;
      const runtimeWindow = modelUsage?.[activeModel]?.contextWindow
        ?? (modelUsage && Object.keys(modelUsage).length === 1 ? Object.values(modelUsage)[0]?.contextWindow : null);
      const maxTokens = runtimeWindow || estimateModelContextWindow(activeModel);
      const usedTokens = lastUsage.inputTokens + lastUsage.outputTokens;
      const durationMs = result?.duration_ms ?? Math.max(0, now() - startedAt);
      const outputDuration = Math.max(0, now() - (firstOutputAt ?? startedAt));
      const speedDuration = result?.duration_api_ms || outputDuration || durationMs;
      const speedTokens = result ? aggregateUsage.outputTokens : Math.max(aggregateUsage.outputTokens, partialOutputTokens);
      return {
        phase, eventType, step: steps.length,
        steps: steps.map(step => ({ ...step, toolCalls: step.toolCalls?.map(call => ({ ...call })) })), text,
        model: activeModel, sessionId: claudeSessionId, claudeSessionId,
        resumeCommand: ephemeral ? '' : buildClaudeResumeCommand(claudeSessionId, { binPath, fromPath }),
        usage: { ...aggregateUsage }, lastUsage: { ...lastUsage }, durationMs,
        touchedFiles: [...touched].map(path => ({ path, added: 0, removed: 0 })),
        contextWindow: {
          usedTokens, maxTokens, cachedTokens: lastUsage.cachedInputTokens,
          usedPercent: Math.min(100, Math.round(usedTokens / maxTokens * 1000) / 10),
          maxSource: runtimeWindow ? 'runtime' : 'estimate', usageSource: 'reported'
        },
        speedTps: speedDuration > 0 && speedTokens > 0 ? Math.round(speedTokens * 10_000 / speedDuration) / 10 : null
      };
    };

    const appendStep = step => {
      steps.push({ index: steps.length + 1, startedAt: now(), ...step });
    };

    const updateMessageUsage = (id, rawUsage, isMainSession = true) => {
      const currentUsage = claudeUsage(rawUsage);
      if (isMainSession) lastUsage = currentUsage;
      perMessageUsage.set(id, currentUsage);
      aggregateUsage = combineClaudeUsage(perMessageUsage.values());
    };

    const readEvent = line => {
      let event;
      try { event = JSON.parse(line); } catch { return; } // Stream may include non-JSON diagnostics.
      if (!event || typeof event !== 'object') return;
      const isMainSession = !event.parent_tool_use_id;
      if (isMainSession && isValidClaudeSessionId(event.session_id)) claudeSessionId = event.session_id;
      let phase = 'thinking';
      if (event.type === 'system' && event.subtype === 'init') {
        if (isValidClaudeModel(event.model)) activeModel = event.model;
        phase = 'starting';
      } else if (event.type === 'stream_event') {
        const partial = event.event;
        if (partial?.type === 'message_start') {
          currentMessageId = partial.message?.id;
          if (isValidClaudeModel(partial.message?.model)) activeModel = partial.message.model;
          if (currentMessageId && partial.message.usage) updateMessageUsage(currentMessageId, partial.message.usage);
        } else if (partial?.type === 'content_block_delta') {
          firstOutputAt ??= now();
          if (partial.delta?.type === 'text_delta') {
            partialChars += partial.delta.text?.length || 0;
            phase = 'answering';
          } else if (partial.delta?.type === 'thinking_delta') {
            partialChars += partial.delta.thinking?.length || 0;
          }
          partialOutputTokens = Math.ceil(partialChars / 4);
        } else if (partial?.type === 'message_delta' && currentMessageId && partial.usage) {
          updateMessageUsage(currentMessageId, {
            input_tokens: lastUsage.inputTokens - lastUsage.cachedInputTokens - lastUsage.cacheCreationInputTokens,
            cache_read_input_tokens: lastUsage.cachedInputTokens,
            cache_creation_input_tokens: lastUsage.cacheCreationInputTokens,
            ...partial.usage
          });
        }
      } else if (event.type === 'assistant') {
        const message = event.message;
        if (isMainSession && isValidClaudeModel(message?.model)) activeModel = message.model;
        if (message?.usage) updateMessageUsage(message.id, message.usage, isMainSession);
        for (const block of Array.isArray(message?.content) ? message.content : []) {
          if (block.type === 'text' && typeof block.text === 'string') {
            firstOutputAt ??= now();
            if (isMainSession) text += (text ? '\n' : '') + block.text;
            phase = 'answering';
            appendStep({ text: block.text });
          } else if (block.type === 'thinking') {
            firstOutputAt ??= now();
            appendStep({ thinking: String(block.thinking ?? '').slice(0, MAX_DIAGNOSTIC) });
          } else if (block.type === 'tool_use' && !tools.has(block.id)) {
            phase = 'tool';
            const tool = { id: block.id, name: block.name, startedAt: now(), status: 'running' };
            const path = block.input?.file_path || block.input?.notebook_path;
            if (EDIT_TOOLS.has(block.name) && typeof path === 'string' && path && !CONTROL_CHARS.test(path)) {
              tool.path = relative(cwd, resolve(cwd, path));
              tool.args = { path: tool.path };
            }
            tools.set(block.id, tool);
            appendStep({ toolCalls: [tool] });
          }
        }
      } else if (event.type === 'user') {
        phase = 'tool';
        for (const block of Array.isArray(event.message?.content) ? event.message.content : []) {
          if (block.type !== 'tool_result') continue;
          const tool = tools.get(block.tool_use_id);
          if (!tool) continue;
          tool.status = block.is_error ? 'failed' : 'completed';
          tool.ok = !block.is_error;
          tool.durationMs = Math.max(0, now() - tool.startedAt);
          if (block.is_error && typeof block.content === 'string') tool.output = block.content.slice(0, MAX_DIAGNOSTIC);
          if (tool.ok && tool.path) touched.add(tool.path);
        }
      } else if (event.type === 'tool_progress') {
        phase = 'tool';
      } else if (event.type === 'result') {
        result = event;
        if (event.usage) aggregateUsage = claudeUsage(event.usage);
        if (!perMessageUsage.size) lastUsage = aggregateUsage;
        if (!event.is_error && typeof event.result === 'string') text = event.result;
        phase = 'finishing';
      } else {
        return;
      }
      if (event.type === 'stream_event') {
        const ts = now();
        if (ts < nextPartialUpdateAt) return;
        nextPartialUpdateAt = ts + 250;
      }
      onProgress?.(snapshot(phase, event.type));
    };

    const completeChild = code => {
      if (finished) return;
      if (!failure && buffer.trim()) {
        try { readEvent(buffer); } catch (err) { failure = err; }
      }
      finished = true;
      clearTimeout(timeoutTimer);
      clearTimeout(idleTimer);
      signal?.removeEventListener('abort', onAbort);
      termination.dispose();
      if (failure) return rejectExec(failure);
      if (result?.is_error || (result && result.subtype && result.subtype !== 'success')) {
        const detail = (Array.isArray(result.errors) ? result.errors.join('\n') : '') || result.result || result.subtype;
        return rejectExec(claudeError('claude-error', String(detail).slice(0, MAX_DIAGNOSTIC)));
      }
      if (code !== 0 || !result) {
        return rejectExec(claudeError('claude-exit', stderr.trim() || `Claude exited with code ${code} without a successful result`));
      }
      resolveExec(snapshot('completed', 'result'));
    };

    const termination = manageWorkerTermination(child, completeChild);
    const fail = error => {
      if (failure || finished) return;
      failure = error;
      termination.terminate();
    };
    const onAbort = () => fail(claudeError('ABORT_ERR', 'Claude execution aborted'));
    const timeoutTimer = setTimeout(() => fail(claudeError('TIMEOUT', 'Claude execution timed out')), timeoutMs);
    const resetIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(claudeError('TIMEOUT', 'Claude execution stopped producing output')), idleTimeoutMs);
    };
    resetIdleTimer();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.once('error', fail);
    child.once('close', completeChild);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (failure) return;
      resetIdleTimer();
      buffer += chunk;
      let newline;
      try {
        while (!failure && (newline = buffer.indexOf('\n')) !== -1) {
          if (newline > MAX_NDJSON_LINE) throw claudeError('claude-output-too-large', 'Claude output line is too large');
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          readEvent(line);
        }
        if (buffer.length > MAX_NDJSON_LINE) throw claudeError('claude-output-too-large', 'Claude output line is too large');
      } catch (err) {
        fail(err);
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      if (!failure) resetIdleTimer();
      stderr = (stderr + chunk).slice(-MAX_DIAGNOSTIC);
    });
    child.stdin.once('error', err => {
      if (err.code !== 'EPIPE') fail(err);
    });
    child.stdin.end(prompt, 'utf8');
    if (signal?.aborted) onAbort();
  });
}
