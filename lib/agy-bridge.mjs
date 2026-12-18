import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveChildProxyEnv } from './proxy.mjs';
import { redactSensitiveText } from './sensitive-text.mjs';
import { manageWorkerTermination } from './worker-process.mjs';

const execFileAsync = promisify(execFile);

export const AGY_BINARY_CACHE_TTL_MS = 120_000;
export const AGY_MODELS_CACHE_TTL_MS = 180_000;
export const AGY_MODELS_FAIL_CACHE_TTL_MS = 15_000;
export const AGY_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);
export const AGY_EXEC_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
export const AGY_DEFAULT_EXEC_TIMEOUT_MS = 45_000;

const AGY_MAX_EXEC_OUTPUT_BYTES = 2 * 1024 * 1024;
const AGY_MAX_EXEC_STDERR_CHARS = 8 * 1024;
const AGY_MAX_WIN32_PROMPT_CHARS = 24_000;

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const SEMVER_CAPTURE_RE = /\bv?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\b/;
const MODEL_EFFORT_SUFFIX_RE = /(?:^|[-_.:/])(xhigh|high|medium|low)$/i;
const LABEL_EFFORT_PAREN_RE = /\((xhigh|high|medium|low)\)\s*$/i;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const PROBE_TIMEOUT_MS = 2_500;
const MODELS_TIMEOUT_MS = 4_500;
const MAX_MODELS_BUFFER = 256 * 1024;
const MAX_MODEL_ID_LENGTH = 200;
const MAX_ERROR_LENGTH = 240;

let binaryCache;
let modelsCache;

export function clearAgyCaches() {
  binaryCache = undefined;
  modelsCache = undefined;
}

export function parseAgySemver(raw) {
  if (typeof raw !== 'string') return null;
  const match = SEMVER_CAPTURE_RE.exec(raw);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] || '';
  const version = prerelease ? `${major}.${minor}.${patch}-${prerelease}` : `${major}.${minor}.${patch}`;
  return { major, minor, patch, prerelease, version };
}

export function isValidAgyModel(model) {
  return typeof model === 'string'
    && model.length <= MAX_MODEL_ID_LENGTH
    && Boolean(model.trim())
    && !model.trimStart().startsWith('-')
    && !CONTROL_CHARS.test(model);
}

export function extractAgyEffortFromModel(modelId, rawLabel = '') {
  const idMatch = MODEL_EFFORT_SUFFIX_RE.exec(String(modelId || '').trim());
  if (idMatch) return idMatch[1].toLowerCase();
  const labelMatch = LABEL_EFFORT_PAREN_RE.exec(String(rawLabel || '').trim());
  if (labelMatch) return labelMatch[1].toLowerCase();
  return '';
}

export function formatAgyModelLabel(modelId, rawLabel = '') {
  const cleanLabel = String(rawLabel || '').replace(ANSI_ESCAPE_RE, '').replace(CONTROL_CHARS, '').trim();
  if (cleanLabel) return cleanLabel;
  const cleanId = String(modelId || '').trim();
  if (!cleanId) return '';
  const effort = extractAgyEffortFromModel(cleanId);
  const base = effort ? cleanId.slice(0, cleanId.length - effort.length - 1) : cleanId;
  const words = base.split(/[-_]+/).filter(Boolean).map(token => {
    const lower = token.toLowerCase();
    if (lower === 'gpt') return 'GPT';
    if (lower === 'pro') return 'Pro';
    if (lower === 'ai') return 'AI';
    if (/^\d+(?:\.\d+)?$/.test(token)) return token;
    return token[0].toUpperCase() + token.slice(1);
  });
  const prettyBase = words.join(' ') || cleanId;
  if (!effort) return prettyBase;
  const effortTitle = effort === 'xhigh' ? 'XHigh' : effort[0].toUpperCase() + effort.slice(1);
  return `${prettyBase} (${effortTitle})`;
}

export function buildAgyChildEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    if (key.toUpperCase() === 'NO_COLOR') continue;
    env[key] = String(value);
  }
  env.NO_COLOR = '1';
  return env;
}

function defaultIsRunnable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveAgyInvocation(binPath, env, { platform = process.platform, isRunnableFn = defaultIsRunnable } = {}) {
  if (platform === 'win32' && /\.cmd$/i.test(binPath)) {
    const siblingExe = join(dirname(binPath), 'agy.exe');
    if (isRunnableFn(siblingExe)) {
      return { command: siblingExe, prefixArgs: [], env };
    }
    return null;
  }
  return { command: binPath, prefixArgs: [], env };
}

function sanitizeAgyError(err) {
  const raw = typeof err === 'string'
    ? err
    : (err?.stderr || err?.stdout || err?.message || '');
  const clean = String(raw || '')
    .replace(ANSI_ESCAPE_RE, '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .find(line => /^error:/i.test(line)) || String(raw || '').replace(ANSI_ESCAPE_RE, '').trim();
  const redacted = clean
    .replace(/\b(?:Bearer\s+)?(?:ya29\.|sk-|AIza)[A-Za-z0-9._-]{6,}/gi, '[REDACTED]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/\s+/g, ' ')
    .trim();
  return redacted.slice(0, MAX_ERROR_LENGTH);
}

function makeUnavailableResult() {
  return {
    available: false,
    path: '',
    version: '',
    source: '',
    fromPath: false
  };
}

async function probeAgyVersion(binPath, env, {
  platform = process.platform,
  execFileFn = execFileAsync,
  isRunnableFn = defaultIsRunnable,
  timeout = PROBE_TIMEOUT_MS
} = {}) {
  const invocation = resolveAgyInvocation(binPath, env, { platform, isRunnableFn });
  if (!invocation) return '';
  const res = await execFileFn(invocation.command, [...invocation.prefixArgs, '--version'], {
    shell: false,
    windowsHide: true,
    env: invocation.env,
    timeout,
    maxBuffer: 64 * 1024
  });
  const output = typeof res === 'string' ? res : `${res?.stdout || ''}\n${res?.stderr || ''}`;
  const parsed = parseAgySemver(output);
  if (parsed) return parsed.version;
  const firstLine = output.replace(ANSI_ESCAPE_RE, '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  return firstLine && firstLine.length <= 64 && !CONTROL_CHARS.test(firstLine) ? firstLine : '';
}

export async function detectAgyBinary({
  home = homedir(),
  env = process.env,
  force = false,
  platform = process.platform,
  isRunnableFn = defaultIsRunnable,
  execFileFn = execFileAsync,
  now = () => Date.now()
} = {}) {
  const windows = platform === 'win32';
  const pathEnv = env?.PATH ?? (windows ? Object.entries(env || {}).find(([key]) => key.toUpperCase() === 'PATH')?.[1] : '') ?? '';
  const appLocal = env?.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const appRoaming = env?.APPDATA || join(home, 'AppData', 'Roaming');
  const candidates = new Map();
  const pathDelimiter = windows ? ';' : delimiter;
  const addFile = (filePath, fromPath) => {
    const clean = typeof filePath === 'string' ? filePath.trim() : '';
    if (!clean || CONTROL_CHARS.test(clean)) return;
    const resolved = resolve(clean);
    const dedupKey = windows ? resolved.toLowerCase() : resolved;
    if (!candidates.has(dedupKey)) candidates.set(dedupKey, { file: resolved, fromPath });
  };
  const addDirectory = (dir, fromPath) => {
    const cleanDir = typeof dir === 'string' ? dir.trim() : '';
    if (!cleanDir) return;
    for (const name of (windows ? ['agy.exe'] : ['agy'])) {
      addFile(join(cleanDir, name), fromPath);
    }
  };
  for (const directory of String(pathEnv).split(pathDelimiter).filter(Boolean)) addDirectory(directory, true);
  addDirectory(join(home, '.local', 'bin'), false);
  addDirectory(join(home, '.agy', 'bin'), false);
  if (windows) {
    addDirectory(join(appLocal, 'agy', 'bin'), false);
    addDirectory(join(appLocal, 'Programs', 'agy', 'bin'), false);
    addDirectory(join(appLocal, 'Programs', 'Antigravity', 'bin'), false);
    addDirectory(join(appLocal, 'Programs', 'Antigravity', 'resources', 'app', 'bin'), false);
    addDirectory(join(appRoaming, 'Antigravity', 'bin'), false);
    addDirectory(join(appLocal, 'Microsoft', 'WinGet', 'Links'), false);
    addDirectory(join(appRoaming, 'npm'), false);
  } else if (platform === 'darwin') {
    addDirectory('/Applications/Antigravity.app/Contents/Resources/app/bin', false);
    addDirectory('/opt/homebrew/bin', false);
    addDirectory('/usr/local/bin', false);
  } else {
    addDirectory('/usr/local/bin', false);
    addDirectory('/usr/bin', false);
  }

  const key = JSON.stringify([platform, [...candidates.keys()]]);
  if (!force && binaryCache?.key === key && binaryCache.execFileFn === execFileFn && now() < binaryCache.expiresAt) {
    const cached = await binaryCache.result;
    return { ...cached };
  }
  const cache = { key, execFileFn, expiresAt: now() + AGY_BINARY_CACHE_TTL_MS };
  cache.result = (async () => {
    const childEnv = buildAgyChildEnv(env);
    for (const { file, fromPath } of candidates.values()) {
      if (!isRunnableFn(file)) continue;
      try {
        const version = await probeAgyVersion(file, childEnv, {
          platform,
          execFileFn,
          isRunnableFn
        });
        if (version) {
          return {
            available: true,
            path: file,
            version,
            source: 'agy-cli',
            fromPath
          };
        }
      } catch {
        // Stale or nonworking candidate precedes a usable binary.
      }
    }
    return makeUnavailableResult();
  })();
  binaryCache = cache;
  const resolved = await cache.result;
  return { ...resolved };
}

export function parseAgyModelsOutput(rawOutput) {
  const text = String(rawOutput || '').replace(ANSI_ESCAPE_RE, '').trim();
  if (!text) return [];
  const results = [];
  const seen = new Set();
  const pushEntry = (rawId, rawLabel = '', source = 'cli') => {
    const id = String(rawId || '').trim();
    if (!isValidAgyModel(id)) return;
    if (/\s/.test(id)) return;
    const lower = id.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    const label = formatAgyModelLabel(id, rawLabel);
    const effort = extractAgyEffortFromModel(id, label);
    results.push({
      id,
      model: id,
      label,
      effort,
      source
    });
  };

  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.models) ? parsed.models : (Array.isArray(parsed?.result?.models) ? parsed.result.models : []));
      for (const item of list) {
        if (typeof item === 'string') {
          pushEntry(item);
        } else if (item && typeof item === 'object') {
          pushEntry(item.id || item.modelId || item.model, item.label || item.displayName || item.name);
        }
      }
      if (results.length > 0) return results;
    } catch {
      // Fall through to line-based parser.
    }
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:fetching\b|available models\b|error:|warning:|usage:|note:|[-=]{3,})/i.test(line)) continue;
    let id = '';
    let label = '';
    const tabIdx = line.indexOf('\t');
    if (tabIdx > 0) {
      id = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const cols = line.split(/\s{2,}/).map(part => part.trim()).filter(Boolean);
      if (cols.length >= 2) {
        id = cols[0];
        label = cols.slice(1).join(' ');
      } else if (/^[a-z0-9][a-z0-9._:/-]{1,120}$/i.test(line) && /[-_./]/.test(line)) {
        id = line;
      }
    }
    if (!id) continue;
    pushEntry(id, label);
  }
  return results;
}

export function mergeAgyModels(capabilityModels = [], cliModels = []) {
  const merged = [];
  const byId = new Map();
  const addModel = (raw, defaultSource) => {
    if (!raw) return;
    const id = typeof raw === 'string'
      ? raw.trim()
      : String(raw.id || raw.modelId || raw.model || '').trim();
    if (!isValidAgyModel(id)) return;
    const rawLabel = typeof raw === 'object'
      ? String(raw.label || raw.displayName || raw.name || '').trim()
      : '';
    const label = formatAgyModelLabel(id, rawLabel);
    const effort = (typeof raw === 'object' && typeof raw.effort === 'string' && raw.effort.trim())
      ? raw.effort.trim().toLowerCase()
      : extractAgyEffortFromModel(id, label);
    const source = (typeof raw === 'object' && typeof raw.source === 'string' && raw.source.trim())
      ? raw.source.trim()
      : defaultSource;
    const key = id.toLowerCase();
    const existing = byId.get(key);
    if (existing) {
      if (!existing.label && label) existing.label = label;
      if (!existing.effort && effort) existing.effort = effort;
      return;
    }
    const entry = { id, model: id, label, effort, source };
    byId.set(key, entry);
    merged.push(entry);
  };
  for (const item of Array.isArray(capabilityModels) ? capabilityModels : []) {
    addModel(item, 'capabilities');
  }
  for (const item of Array.isArray(cliModels) ? cliModels : []) {
    addModel(item, 'cli');
  }
  return merged;
}

export async function listAgyModels({
  home = homedir(),
  env = process.env,
  force = false,
  platform = process.platform,
  isRunnableFn = defaultIsRunnable,
  execFileFn = execFileAsync,
  now = () => Date.now(),
  timeout = MODELS_TIMEOUT_MS
} = {}) {
  const binary = await detectAgyBinary({
    home,
    env,
    force,
    platform,
    isRunnableFn,
    execFileFn,
    now
  });
  if (!binary.available) {
    return {
      ...binary,
      modelsLoaded: false,
      models: [],
      error: ''
    };
  }

  const key = JSON.stringify([platform, binary.path, binary.version]);
  if (!force && modelsCache?.key === key && modelsCache.execFileFn === execFileFn && now() < modelsCache.expiresAt) {
    const cached = await modelsCache.result;
    return {
      ...binary,
      modelsLoaded: cached.modelsLoaded,
      models: cached.models.map(item => ({ ...item })),
      error: cached.error
    };
  }

  const childEnv = buildAgyChildEnv(env);
  const invocation = resolveAgyInvocation(binary.path, childEnv, { platform, isRunnableFn });
  if (!invocation) {
    return {
      ...binary,
      modelsLoaded: false,
      models: [],
      error: ''
    };
  }

  const cache = { key, execFileFn, expiresAt: now() + AGY_MODELS_CACHE_TTL_MS };
  cache.result = (async () => {
    try {
      const res = await execFileFn(invocation.command, [...invocation.prefixArgs, 'models'], {
        shell: false,
        windowsHide: true,
        env: invocation.env,
        timeout,
        maxBuffer: MAX_MODELS_BUFFER
      });
      const stdout = typeof res === 'string' ? res : String(res?.stdout || '');
      const models = parseAgyModelsOutput(stdout);
      if (models.length === 0) {
        cache.expiresAt = now() + AGY_MODELS_FAIL_CACHE_TTL_MS;
      }
      return {
        modelsLoaded: models.length > 0,
        models,
        error: ''
      };
    } catch (err) {
      cache.expiresAt = now() + AGY_MODELS_FAIL_CACHE_TTL_MS;
      return {
        modelsLoaded: false,
        models: [],
        error: sanitizeAgyError(err)
      };
    }
  })();
  modelsCache = cache;
  const resolved = await cache.result;
  return {
    ...binary,
    modelsLoaded: resolved.modelsLoaded,
    models: resolved.models.map(item => ({ ...item })),
    error: resolved.error
  };
}

function makeAgyError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function createAgyAbortError(reason) {
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Request aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

export function normalizeAgyExecEffort(raw) {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!clean) return '';
  if (clean === 'minimal') return 'low';
  if (clean === 'ultra' || clean === 'persistent') return 'max';
  return AGY_EXEC_EFFORTS.includes(clean) ? clean : '';
}

function buildAgyExecPrompt({ system = '', prompt = '', platform = process.platform } = {}) {
  const sys = typeof system === 'string' ? system.trim() : '';
  const body = typeof prompt === 'string' ? prompt.trim() : '';
  const combined = sys ? `${sys}\n\n${body}` : body;
  if (platform === 'win32' && combined.length > AGY_MAX_WIN32_PROMPT_CHARS) {
    return `${combined.slice(0, AGY_MAX_WIN32_PROMPT_CHARS - 3).trimEnd()}...`;
  }
  return combined;
}

export async function runAgyExec({
  binPath = '',
  prompt,
  system = '',
  model = '',
  reasoningEffort = '',
  cwd = tmpdir(),
  timeoutMs = AGY_DEFAULT_EXEC_TIMEOUT_MS,
  signal,
  home = homedir(),
  env = process.env,
  proxySettings,
  readSystemProxies,
  platform = process.platform,
  spawnFn = spawn,
  isRunnableFn = defaultIsRunnable,
  execFileFn = execFileAsync,
  now = () => Date.now()
} = {}) {
  if (signal?.aborted) throw createAgyAbortError(signal.reason);
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw makeAgyError('prompt-required', 'Prompt must be a non-empty string');
  }
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (cleanModel && !isValidAgyModel(cleanModel)) {
    throw makeAgyError('invalid-model', 'Invalid Antigravity model identifier');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw makeAgyError('invalid-timeout', 'Timeout must be a positive number');
  }

  let resolvedBin = typeof binPath === 'string' ? binPath.trim() : '';
  if (resolvedBin && CONTROL_CHARS.test(resolvedBin)) {
    throw makeAgyError('agy-unavailable', 'Invalid Antigravity CLI path');
  }
  if (!resolvedBin) {
    const detected = await detectAgyBinary({ home, env, platform, isRunnableFn, execFileFn, now });
    if (!detected.available || !detected.path) {
      throw makeAgyError('agy-unavailable', 'Antigravity CLI (agy) is not detected on this machine');
    }
    resolvedBin = detected.path;
  }
  if (signal?.aborted) throw createAgyAbortError(signal.reason);

  const proxyEnv = await resolveChildProxyEnv(env, { home, proxySettings, readSystemProxies });
  if (signal?.aborted) throw createAgyAbortError(signal.reason);

  const childEnv = buildAgyChildEnv(proxyEnv);
  const invocation = resolveAgyInvocation(resolvedBin, childEnv, { platform, isRunnableFn });
  if (!invocation) {
    throw makeAgyError('agy-unavailable', 'Antigravity CLI executable could not be resolved');
  }

  const mappedEffort = normalizeAgyExecEffort(reasoningEffort);
  const finalPrompt = buildAgyExecPrompt({ system, prompt, platform });
  const args = [
    ...invocation.prefixArgs,
    '--output-format', 'text',
    '--disable-slash-commands',
    '--print-timeout', `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`
  ];
  if (cleanModel) args.push('--model', cleanModel);
  if (mappedEffort) args.push('--effort', mappedEffort);
  args.push('--print', finalPrompt);

  const startedAt = now();
  return new Promise((resolveExec, rejectExec) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let outputOverflow = false;
    let stdoutBytes = 0;
    const stdoutChunks = [];
    let stderrText = '';

    let child;
    try {
      child = spawnFn(invocation.command, args, {
        cwd,
        env: invocation.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        detached: platform !== 'win32'
      });
    } catch (err) {
      rejectExec(makeAgyError(err?.code || 'agy-spawn-failed', sanitizeAgyError(err) || 'Failed to start Antigravity CLI'));
      return;
    }

    let timeoutTimer;
    let termination;
    const cleanup = () => {
      clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onAbort);
      termination?.dispose?.();
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) rejectExec(err);
      else resolveExec(value);
    };

    const completeChild = code => {
      if (settled) return;
      const durationMs = Math.max(0, now() - startedAt);
      if (aborted) {
        finish(createAgyAbortError(signal?.reason));
        return;
      }
      if (timedOut) {
        finish(makeAgyError('timeout', `Antigravity CLI timed out after ${timeoutMs}ms`));
        return;
      }
      if (outputOverflow) {
        finish(makeAgyError('agy-output-too-large', 'Antigravity CLI output exceeded maximum size'));
        return;
      }
      const exitCode = typeof code === 'number' ? code : 1;
      const text = Buffer.concat(stdoutChunks).toString('utf8').replace(ANSI_ESCAPE_RE, '').trim();
      if (exitCode !== 0) {
        const detail = sanitizeAgyError(redactSensitiveText(stderrText || text)) || `Antigravity CLI exited with code ${exitCode}`;
        finish(makeAgyError('agy-exec-failed', detail, { exitCode }));
        return;
      }
      if (!text) {
        finish(makeAgyError('agy-empty-output', 'Antigravity CLI returned an empty response'));
        return;
      }
      finish(null, {
        ok: true,
        text,
        model: cleanModel,
        durationMs
      });
    };

    termination = manageWorkerTermination(child, completeChild);
    const onAbort = () => {
      if (settled) return;
      aborted = true;
      termination.terminate();
    };
    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      termination.terminate();
    }, timeoutMs);
    timeoutTimer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', chunk => {
      if (settled || outputOverflow) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      stdoutBytes += buf.length;
      if (stdoutBytes > AGY_MAX_EXEC_OUTPUT_BYTES) {
        outputOverflow = true;
        termination.terminate();
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr?.on('data', chunk => {
      if (settled) return;
      stderrText = (stderrText + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))).slice(-AGY_MAX_EXEC_STDERR_CHARS);
    });

    child.once('error', err => {
      finish(makeAgyError(err?.code || 'agy-spawn-failed', sanitizeAgyError(redactSensitiveText(err?.message || String(err))) || 'Antigravity CLI process error'));
    });

    child.once('close', completeChild);
    if (signal?.aborted) onAbort();
  });
}
