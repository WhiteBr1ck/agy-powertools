import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { estimateModelContextWindow } from './model-context.mjs';

const execFileAsync = promisify(execFile);

export const AGY_CLI_BRIDGE_BASE_URL = 'http://127.0.0.1/agy-cli/v1';
export const AGY_CLI_DENY_SETTINGS = JSON.stringify({
  permissions: {
    deny: ['write_file(*)', 'command(*)', 'read_file(*)', 'mcp(*/*)']
  }
});

const MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,127}$/;
const FIXED_EFFORT_SUFFIX_RE = /(?:^|[-_.:])(?:low|medium|high|xhigh|max|minimal|none)$/i;
const EFFORT_SUFFIX_RE = /^(.+?)-(low|medium|high|xhigh|max)$/i;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const VALID_CLI_EFFORTS = new Set(EFFORT_ORDER);
const DEFAULT_MAX_ARGV_PROMPT_CHARS = 26_000;

function makeCodedError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

export function isAgyCliBridgeUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return false;
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').trim().toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return false;
    if (parsed.port !== '') return false;
    return parsed.pathname.replace(/\/+$/, '').toLowerCase() === '/agy-cli/v1';
  } catch {
    return false;
  }
}

export function resolveAgyBinary({ home = homedir(), env = process.env } = {}) {
  const override = typeof env?.AGY_CLI_BIN === 'string' ? env.AGY_CLI_BIN.trim() : '';
  if (override && existsSync(override)) return override;

  const isWin = process.platform === 'win32';
  const defaultBin = join(home, '.gemini', 'bin', isWin ? 'agy.exe' : 'agy');
  if (existsSync(defaultBin)) return defaultBin;

  const pathEnv = typeof env?.PATH === 'string' ? env.PATH : (typeof env?.Path === 'string' ? env.Path : '');
  const sep = isWin ? ';' : ':';
  const names = isWin ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  for (const dir of pathEnv.split(sep)) {
    const clean = dir.trim();
    if (!clean) continue;
    for (const name of names) {
      const candidate = join(clean, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return '';
}

export function parseAgyModelsOutput(stdout, { now = Date.now() } = {}) {
  const grouped = new Map();
  const lines = String(stdout || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const id = line.split(/\t|\s{2,}/, 1)[0].trim();
    if (!MODEL_ID_RE.test(id)) continue;
    const match = EFFORT_SUFFIX_RE.exec(id);
    const baseId = match ? match[1] : id;
    const effort = match ? match[2].toLowerCase() : null;
    if (!grouped.has(baseId)) {
      grouped.set(baseId, new Set());
    }
    if (effort && VALID_CLI_EFFORTS.has(effort)) {
      grouped.get(baseId).add(effort);
    }
  }
  const models = [...grouped.keys()];
  const modelMeta = Object.create(null);
  for (const baseId of models) {
    const effortSet = grouped.get(baseId);
    const reasoningEfforts = EFFORT_ORDER.filter(level => effortSet.has(level));
    modelMeta[baseId] = {
      contextWindow: estimateModelContextWindow(baseId),
      limitKind: 'total',
      sourceField: 'context_window',
      imageInput: false,
      reasoningEfforts,
      fetchedAt: now
    };
  }
  return { models, modelMeta: { ...modelMeta } };
}

export function buildAgyCliPrompt(system = '', prompt = '', { maxChars = DEFAULT_MAX_ARGV_PROMPT_CHARS } = {}) {
  const sys = typeof system === 'string' ? system.trim() : '';
  const body = typeof prompt === 'string' ? prompt : String(prompt ?? '');
  let combined = sys
    ? `<instructions>\n${sys}\n</instructions>\n\n<input>\n${body}\n</input>\n\nFollow <instructions> strictly. Output ONLY the final answer with no extra commentary or tool calls.`
    : body;
  const limit = Number.isFinite(maxChars) && maxChars > 200 ? Math.floor(maxChars) : DEFAULT_MAX_ARGV_PROMPT_CHARS;
  if (combined.length > limit) {
    const marker = '\n...[truncated]...\n';
    const available = Math.max(20, limit - marker.length);
    const headLen = Math.floor(available * 0.4);
    const tailLen = Math.max(0, available - headLen);
    combined = `${combined.slice(0, headLen)}${marker}${combined.slice(combined.length - tailLen)}`;
  }
  return combined;
}

export function buildAgyRunArgs({ model, system, prompt, reasoningEffort, outputFormat }) {
  const cleanModel = String(model || '').trim();
  const rawEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim().toLowerCase() : '';
  const useEffort = rawEffort && VALID_CLI_EFFORTS.has(rawEffort) && !FIXED_EFFORT_SUFFIX_RE.test(cleanModel);
  const combinedPrompt = buildAgyCliPrompt(system, prompt);
  return [
    '--model', cleanModel,
    ...(useEffort ? ['--effort', rawEffort] : []),
    '--disable-slash-commands',
    '--dangerously-skip-permissions',
    '--settings', AGY_CLI_DENY_SETTINGS,
    '--output-format', outputFormat,
    '-p', combinedPrompt
  ];
}

function parseLastJsonObject(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      return JSON.parse(line);
    } catch {}
  }
  const trimmed = String(text || '').trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return JSON.parse(trimmed);
  }
  return null;
}

function killChildSafe(child) {
  if (!child || child.killed) return;
  try { child.kill('SIGTERM'); } catch {}
  const forceTimer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch {}
  }, 500);
  forceTimer.unref?.();
}

export async function listAgyCliModels({
  home = homedir(),
  env = process.env,
  signal,
  timeoutMs = 15000,
  execFileFn = execFileAsync
} = {}) {
  const bin = resolveAgyBinary({ home, env });
  if (!bin) {
    return { ok: false, code: 'agy-cli-not-found', error: 'Antigravity CLI (agy) not found', models: [] };
  }
  try {
    const { stdout } = await execFileFn(bin, ['models'], {
      cwd: tmpdir(),
      timeout: Math.max(1000, timeoutMs),
      signal,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024
    });
    const parsed = parseAgyModelsOutput(stdout);
    if (!parsed.models.length) {
      return { ok: false, code: 'empty-models', error: 'Antigravity CLI returned no models', models: [] };
    }
    return { ok: true, models: parsed.models, modelMeta: parsed.modelMeta };
  } catch (err) {
    return {
      ok: false,
      code: err?.code || (err?.name === 'AbortError' ? 'ABORT_ERR' : 'agy-cli-error'),
      error: String(err?.stderr || err?.message || err || 'Failed to list Antigravity CLI models').trim().slice(0, 400),
      models: []
    };
  }
}

export async function completeAgyCliText({
  model,
  system = '',
  prompt,
  reasoningEffort = '',
  includeResponseMetadata = false,
  home = homedir(),
  env = process.env,
  signal,
  timeoutMs = 45000,
  spawnFn = spawn
} = {}) {
  const bin = resolveAgyBinary({ home, env });
  if (!bin) {
    throw makeCodedError('agy-cli-not-found', 'Antigravity CLI (agy) not found');
  }
  if (signal?.aborted) {
    throw makeCodedError('ABORT_ERR', 'Request aborted');
  }
  const args = buildAgyRunArgs({ model, system, prompt, reasoningEffort, outputFormat: 'json' });

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawnFn(bin, args, {
      cwd: tmpdir(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const finishErr = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const finishOk = val => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const onAbort = () => {
      killChildSafe(child);
      finishErr(makeCodedError('ABORT_ERR', 'Request aborted'));
    };
    const timer = setTimeout(() => {
      killChildSafe(child);
      finishErr(makeCodedError('ETIMEDOUT', `Antigravity CLI timed out after ${timeoutMs}ms`));
    }, Math.max(1000, timeoutMs));
    timer.unref?.();
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.once('error', err => finishErr(makeCodedError(err?.code || 'agy-cli-error', err?.message || String(err))));
    child.once('close', code => {
      if (settled) return;
      let parsed = null;
      try {
        parsed = parseLastJsonObject(stdout);
      } catch {}
      if (!parsed) {
        const msg = (stderr || stdout || `Antigravity CLI exited with code ${code}`).trim().slice(0, 400);
        finishErr(makeCodedError('agy-cli-error', msg));
        return;
      }
      if (parsed.status !== 'SUCCESS') {
        const msg = String(parsed.error || stderr || `Antigravity CLI status: ${parsed.status}`).trim().slice(0, 400);
        finishErr(makeCodedError('agy-cli-error', msg));
        return;
      }
      const text = typeof parsed.response === 'string' ? parsed.response.trim() : '';
      finishOk(includeResponseMetadata ? { text, finishReason: parsed.finished_reason || 'stop' } : text);
    });
  });
}

export async function streamAgyCliText({
  model,
  system = '',
  prompt,
  reasoningEffort = '',
  home = homedir(),
  env = process.env,
  signal,
  timeoutMs = 120000,
  onDelta,
  spawnFn = spawn
} = {}) {
  const bin = resolveAgyBinary({ home, env });
  if (!bin) {
    throw makeCodedError('agy-cli-not-found', 'Antigravity CLI (agy) not found');
  }
  if (signal?.aborted) {
    throw makeCodedError('ABORT_ERR', 'Request aborted');
  }
  const args = buildAgyRunArgs({ model, system, prompt, reasoningEffort, outputFormat: 'stream-json' });

  return new Promise((resolve, reject) => {
    let settled = false;
    let lineBuf = '';
    let stderr = '';
    let full = '';
    let finalResult = null;
    const child = spawnFn(bin, args, {
      cwd: tmpdir(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const finishErr = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const finishOk = val => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const onAbort = () => {
      killChildSafe(child);
      finishErr(makeCodedError('ABORT_ERR', 'Request aborted'));
    };
    const timer = setTimeout(() => {
      killChildSafe(child);
      finishErr(makeCodedError('ETIMEDOUT', `Antigravity CLI timed out after ${timeoutMs}ms`));
    }, Math.max(1000, timeoutMs));
    timer.unref?.();
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    const handleLine = rawLine => {
      const line = rawLine.trim();
      if (!line.startsWith('{')) return;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      if (obj?.event === 'step_update' && obj.step_update?.step_type === 'agent_response' && typeof obj.step_update.text_delta === 'string') {
        const chunk = obj.step_update.text_delta;
        if (chunk) {
          full += chunk;
          if (typeof onDelta === 'function') onDelta(chunk, full);
        }
      } else if (obj?.event === 'result' && obj.result && typeof obj.result === 'object') {
        finalResult = obj.result;
      }
    };

    child.stdout?.on('data', chunk => {
      lineBuf += String(chunk);
      let idx;
      while ((idx = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 1);
        handleLine(line);
      }
    });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.once('error', err => finishErr(makeCodedError(err?.code || 'agy-cli-error', err?.message || String(err))));
    child.once('close', code => {
      if (settled) return;
      if (lineBuf.trim()) handleLine(lineBuf);
      if (finalResult?.status && finalResult.status !== 'SUCCESS') {
        const msg = String(finalResult.error || stderr || `Antigravity CLI status: ${finalResult.status}`).trim().slice(0, 400);
        finishErr(makeCodedError('agy-cli-error', msg));
        return;
      }
      if (!finalResult && code !== 0 && !full) {
        const msg = (stderr || `Antigravity CLI exited with code ${code}`).trim().slice(0, 400);
        finishErr(makeCodedError('agy-cli-error', msg));
        return;
      }
      if (!full && typeof finalResult?.response === 'string' && finalResult.response) {
        full = finalResult.response;
        if (typeof onDelta === 'function') onDelta(full, full);
      }
      finishOk(full);
    });
  });
}
