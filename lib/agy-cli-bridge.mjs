import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { manageWorkerTermination } from './worker-process.mjs';

const execFileAsync = promisify(execFile);

export const AGY_BINARY_CACHE_TTL_MS = 120_000;
export const DEFAULT_AGY_TITLE_MODEL = 'gemini-4-hydrogen-medium';
export const DEFAULT_AGY_TITLE_TIMEOUT_MS = 45_000;

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const AGY_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRIPPED_ENV_KEYS = new Set([
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_PROJECT_ID',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT'
]);
const PROBE_TIMEOUT_MS = 5000;
const CLEANUP_TIMEOUT_MS = 10_000;
const MAX_STDERR_CHARS = 4000;
const MAX_STDOUT_CHARS = 4 * 1024 * 1024;
const TITLE_JSON_SCHEMA = JSON.stringify({
  type: 'object',
  properties: { title: { type: 'string' } },
  required: ['title']
});

let binaryCache;

export function clearAgyCaches() {
  binaryCache = undefined;
}

export function isValidAgyModel(model) {
  return typeof model === 'string' && !CONTROL_CHARS.test(model) && AGY_MODEL_RE.test(model.trim());
}

export function buildAgyChildEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    if (STRIPPED_ENV_KEYS.has(key.toUpperCase())) continue;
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

function defaultIsExistingFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function findInPath(names, pathValue, check, pathSep = delimiter) {
  for (const dir of String(pathValue || '').split(pathSep).filter(Boolean)) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (check(candidate)) return candidate;
    }
  }
  return '';
}

function candidateBinaryPaths(platform, env, home, check) {
  const names = platform === 'win32' ? ['agy.exe'] : ['agy'];
  const pathKey = Object.keys(env || {}).find(k => k.toLowerCase() === 'path') || 'PATH';
  const pathSep = platform === 'win32' ? ';' : ':';
  const fromPath = findInPath(names, env?.[pathKey], check, pathSep);
  const candidates = [];
  if (fromPath) candidates.push({ path: fromPath, fromPath: true });

  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA || env?.LocalAppData || join(home, 'AppData', 'Local');
    candidates.push(
      { path: join(localAppData, 'agy', 'bin', 'agy.exe'), fromPath: false },
      { path: join(localAppData, 'Programs', 'agy', 'agy.exe'), fromPath: false }
    );
  } else {
    candidates.push(
      { path: join(home, '.local', 'bin', 'agy'), fromPath: false },
      { path: '/opt/homebrew/bin/agy', fromPath: false },
      { path: '/usr/local/bin/agy', fromPath: false }
    );
  }
  return candidates;
}

export async function discoverAgyBinary({
  force = false,
  platform = process.platform,
  env = process.env,
  home = homedir(),
  now = Date.now(),
  isRunnableFn
} = {}) {
  const pathKey = Object.keys(env || {}).find(k => k.toLowerCase() === 'path') || 'PATH';
  const cacheKey = `${platform}|${home}|${String(env?.[pathKey] || '')}`;
  const useCache = typeof isRunnableFn !== 'function';
  if (useCache && !force && binaryCache && binaryCache.key === cacheKey && now - binaryCache.checkedAt < AGY_BINARY_CACHE_TTL_MS) {
    return binaryCache.result;
  }

  const check = typeof isRunnableFn === 'function'
    ? isRunnableFn
    : (platform === 'win32' ? defaultIsExistingFile : defaultIsRunnable);
  const seen = new Set();
  for (const item of candidateBinaryPaths(platform, env, home, check)) {
    const key = platform === 'win32' ? item.path.toLowerCase() : item.path;
    if (!item.path || seen.has(key)) continue;
    seen.add(key);
    if (check(item.path)) {
      const result = { available: true, path: item.path, fromPath: item.fromPath };
      if (useCache) binaryCache = { key: cacheKey, checkedAt: now, result };
      return result;
    }
  }

  const unavailable = { available: false, path: '', fromPath: false };
  if (useCache) binaryCache = { key: cacheKey, checkedAt: now, result: unavailable };
  return unavailable;
}

export function parseAgyModelsOutput(stdout = '') {
  const seen = new Set();
  const models = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const tabIdx = line.indexOf('\t');
    const slug = (tabIdx >= 0 ? line.slice(0, tabIdx) : line.split(/\s+/)[0]).trim();
    const label = (tabIdx >= 0 ? line.slice(tabIdx + 1) : slug).trim();
    if (!isValidAgyModel(slug) || seen.has(slug)) continue;
    seen.add(slug);
    models.push({ id: slug, label: label || slug });
  }
  return models;
}

export async function listAgyModels({
  force = false,
  platform = process.platform,
  env = process.env,
  home = homedir(),
  execFileFn = execFileAsync,
  isRunnableFn
} = {}) {
  const bin = await discoverAgyBinary({ force, platform, env, home, isRunnableFn });
  if (!bin.available) {
    return { available: false, path: '', models: [], error: 'agy CLI not found' };
  }
  try {
    const { stdout = '' } = await execFileFn(bin.path, ['models'], {
      env: buildAgyChildEnv(env),
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 512 * 1024
    });
    const models = parseAgyModelsOutput(stdout);
    return {
      available: true,
      path: bin.path,
      models,
      ...(models.length ? {} : { error: 'No models returned by agy models' })
    };
  } catch (err) {
    return {
      available: true,
      path: bin.path,
      models: [],
      error: err?.message || 'Failed to list agy models'
    };
  }
}

function defaultEmptyCwd() {
  const dir = join(tmpdir(), 'agy-powertools-agy-title-cwd');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function extractTitleFromStructuredOrText(result) {
  if (!result || typeof result !== 'object') return '';
  if (result.structured_output && typeof result.structured_output === 'object') {
    const title = String(result.structured_output.title ?? '').trim();
    if (title) return title;
  }
  const raw = String(result.response ?? '').trim();
  if (!raw) return '';
  const firstJsonLine = raw.split(/\r?\n/).find(line => line.trim().startsWith('{'));
  if (firstJsonLine) {
    try {
      const parsed = JSON.parse(firstJsonLine);
      if (parsed && typeof parsed.title === 'string' && parsed.title.trim()) {
        return parsed.title.trim();
      }
    } catch {}
  }
  return raw;
}

async function cleanupEphemeralConversation(binPath, conversationId, cwd, childEnv, execFileFn) {
  const cleanId = String(conversationId || '').trim();
  if (!UUID_RE.test(cleanId)) return;
  try {
    await execFileFn(binPath, ['conversations', 'clean', '-y', cleanId], {
      cwd,
      env: childEnv,
      windowsHide: true,
      timeout: CLEANUP_TIMEOUT_MS
    });
  } catch {}
}

export async function runAgyTitlePrompt({
  model = DEFAULT_AGY_TITLE_MODEL,
  system = '',
  prompt = '',
  timeoutMs = DEFAULT_AGY_TITLE_TIMEOUT_MS,
  signal,
  cleanupConversation = true,
  binaryPath = '',
  env = process.env,
  home = homedir(),
  platform = process.platform,
  spawnFn = spawn,
  execFileFn = execFileAsync,
  isRunnableFn,
  cwd
} = {}) {
  const chosenModel = String(model || DEFAULT_AGY_TITLE_MODEL).trim() || DEFAULT_AGY_TITLE_MODEL;
  if (!isValidAgyModel(chosenModel)) {
    return { ok: false, code: 'invalid-model', text: '', conversationId: '', model: chosenModel, error: 'Invalid agy model name' };
  }

  let binPath = typeof binaryPath === 'string' ? binaryPath.trim() : '';
  if (!binPath) {
    const bin = await discoverAgyBinary({ platform, env, home, isRunnableFn });
    if (!bin.available) {
      return { ok: false, code: 'agy-cli-unavailable', text: '', conversationId: '', model: chosenModel, error: 'Antigravity CLI (agy) not found' };
    }
    binPath = bin.path;
  }

  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(5000, Math.min(120_000, Math.round(Number(timeoutMs))))
    : DEFAULT_AGY_TITLE_TIMEOUT_MS;
  const workDir = cwd || defaultEmptyCwd();
  const childEnv = buildAgyChildEnv(env);
  const printTimeoutSec = Math.max(5, Math.ceil(effectiveTimeout / 1000));
  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--model', chosenModel,
    '--disable-slash-commands',
    '--print-timeout', `${printTimeoutSec}s`,
    '--json-schema', TITLE_JSON_SCHEMA
  ];

  const userContent = [
    String(system || '').trim(),
    'Do not call any tools, read files, or run commands. Return ONLY the single JSON object matching the schema.',
    `Title:\n${String(prompt ?? '')}`
  ].filter(Boolean).join('\n\n');

  let child;
  try {
    child = spawnFn(binPath, args, {
      cwd: workDir,
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  } catch (err) {
    return { ok: false, code: 'agy-spawn-failed', text: '', conversationId: '', model: chosenModel, error: err?.message || 'Failed to spawn agy CLI' };
  }

  let conversationId = '';
  let terminalResult = null;
  let stdoutBuf = '';
  let stderr = '';
  let timedOut = false;
  let aborted = false;

  child.stdout?.on('data', chunk => {
    if (stdoutBuf.length < MAX_STDOUT_CHARS) stdoutBuf += chunk.toString('utf8');
  });
  child.stderr?.on('data', chunk => {
    if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.toString('utf8');
  });
  child.stdin?.on('error', () => {});

  let closed = false;
  let resolveClose;
  const closePromise = new Promise(resolve => { resolveClose = resolve; });
  const terminator = manageWorkerTermination(child, code => {
    closed = true;
    resolveClose({ code, err: null });
  });
  child.once('error', err => {
    if (!closed) {
      closed = true;
      resolveClose({ code: null, err });
    }
  });
  child.once('close', code => {
    if (!closed) {
      closed = true;
      resolveClose({ code, err: null });
    }
  });

  const onAbort = () => {
    aborted = true;
    terminator.terminate();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    terminator.terminate();
  }, effectiveTimeout + 2000);
  timer.unref?.();

  try {
    if (!aborted && child.stdin) {
      child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: userContent } })}\n`);
      child.stdin.end();
    }

    const { code, err } = await closePromise;
    for (const rawLine of stdoutBuf.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (typeof obj?.conversation_id === 'string' && !conversationId) {
          conversationId = obj.conversation_id.trim();
        }
        if (obj?.event === 'result' && obj.result && typeof obj.result === 'object') {
          terminalResult = obj.result;
          if (typeof obj.result.conversation_id === 'string' && obj.result.conversation_id.trim()) {
            conversationId = obj.result.conversation_id.trim();
          }
        }
      } catch {}
    }

    if (err) {
      return { ok: false, code: 'agy-spawn-failed', text: '', conversationId, model: chosenModel, error: err?.message || 'agy CLI failed' };
    }
    if (aborted) {
      return { ok: false, code: 'aborted', text: '', conversationId, model: chosenModel, error: 'Aborted' };
    }
    if (timedOut) {
      return { ok: false, code: 'timeout', text: '', conversationId, model: chosenModel, error: `agy CLI timed out after ${effectiveTimeout}ms` };
    }
    if (terminalResult && terminalResult.status !== 'SUCCESS') {
      return { ok: false, code: 'agy-error', text: '', conversationId, model: chosenModel, error: terminalResult.error || `agy CLI status ${terminalResult.status}` };
    }
    if (code !== 0 && !terminalResult) {
      return { ok: false, code: 'agy-error', text: '', conversationId, model: chosenModel, error: stderr.trim() || `agy CLI exited with code ${code}` };
    }

    const text = extractTitleFromStructuredOrText(terminalResult);
    if (!text) {
      return { ok: false, code: 'empty-response', text: '', conversationId, model: chosenModel, error: 'Empty title response from agy CLI' };
    }
    return { ok: true, text, conversationId, model: chosenModel };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    terminator.dispose();
    if (cleanupConversation && conversationId) {
      await cleanupEphemeralConversation(binPath, conversationId, workDir, childEnv, execFileFn);
    }
  }
}
