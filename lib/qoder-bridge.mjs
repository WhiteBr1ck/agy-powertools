import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const QODER_BINARY_CACHE_TTL_MS = 120_000;
export const QODER_UNAVAILABLE_CACHE_TTL_MS = 20_000;
export const QODER_MODELS_CACHE_TTL_MS = 300_000;
export const DEFAULT_QODER_MODEL = 'Auto';
export const DEFAULT_QODER_IDLE_TIMEOUT_MS = 900_000;

const QODER_PROBE_TIMEOUT_MS = 8_000;
const QODER_MODELS_TIMEOUT_MS = 15_000;
const QODER_KILL_GRACE_MS = 1_500;
const QODER_IDLE_CHECK_INTERVAL_MS = 5_000;
const MAX_STDERR_CHARS = 8 * 1024;
const MAX_TOOL_DETAIL_CHARS = 200;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const QODER_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const QODER_SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const SEMVER_RE = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/;
const ANSI_RE = /\x1b\[[0-9;]*m/g;

const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'NotebookEdit']);

const binaryCache = new Map();
const modelsCache = new Map();

export function clearQoderCaches() {
  binaryCache.clear();
  modelsCache.clear();
}

function makeCodedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Operation aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function truncateText(value, maxChars) {
  const str = typeof value === 'string' ? value : String(value ?? '');
  if (str.length <= maxChars) return str;
  return str.slice(0, maxChars);
}

function safeExists(existsFn, targetPath) {
  if (!targetPath) return false;
  try {
    return Boolean(existsFn(targetPath));
  } catch {
    return false;
  }
}

function isExecutablePath(targetPath, { existsSyncFn, accessSyncFn, statSyncFn }) {
  if (!targetPath) return false;
  if (!safeExists(existsSyncFn, targetPath)) return false;
  let stat;
  try {
    stat = statSyncFn(targetPath);
  } catch {
    return false;
  }
  if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) return false;
  try {
    accessSyncFn(targetPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isValidQoderModel(model) {
  if (typeof model !== 'string') return false;
  if (model.length < 1 || model.length > 128) return false;
  if (CONTROL_CHARS_RE.test(model)) return false;
  return QODER_MODEL_RE.test(model);
}

export function isValidQoderSessionId(sessionId) {
  if (typeof sessionId !== 'string') return false;
  return QODER_SESSION_ID_RE.test(sessionId);
}

export function buildQoderChildEnv(baseEnv = process.env, { home = homedir() } = {}) {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    out[key] = String(value);
  }

  const pathKey = Object.keys(out).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  const existingPath = out[pathKey] || '';
  for (const key of Object.keys(out)) {
    if (key !== pathKey && key.toUpperCase() === 'PATH') delete out[key];
  }

  const prependDirs = [
    join(home, '.local', 'bin'),
    join(home, '.qoder', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    dirname(process.execPath)
  ].filter(Boolean);

  const segments = [...prependDirs, ...existingPath.split(delimiter)];
  const seen = new Set();
  const unique = [];
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const dedupKey = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    unique.push(trimmed);
  }

  out[pathKey] = unique.join(delimiter);
  out.NO_COLOR = '1';
  out.FORCE_COLOR = '0';
  return out;
}

function buildQoderCacheKey({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  const source = env || {};
  return `${platform}\0${home}\0${source.QODER_CLI_PATH || ''}\0${source.PATH || source.Path || ''}\0${source.LOCALAPPDATA || ''}`;
}

function parseVersionString(stdout, stderr) {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const firstLine = combined
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean) || '';
  if (!firstLine) return '';
  const match = SEMVER_RE.exec(firstLine);
  return match ? match[0] : firstLine.slice(0, 120);
}

function execProcess(cmd, args, { env = process.env, cwd, timeoutMs = QODER_PROBE_TIMEOUT_MS, spawnFn = spawn } = {}) {
  return new Promise(resolvePromise => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let killTimer = null;
    let child = null;

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise(result);
    };

    const terminate = () => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child && child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
        }, QODER_KILL_GRACE_MS);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }
    };

    try {
      child = spawnFn(cmd, args, {
        ...(cwd ? { cwd } : {}),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false
      });
    } catch (err) {
      finish({
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: err?.message || String(err),
        ...(typeof err?.code === 'string' && err.code ? { errorCode: err.code } : {})
      });
      return;
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        stdout += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        if (stderr.length < MAX_STDERR_CHARS) {
          stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
        }
      });
    }

    child.once('error', err => {
      finish({
        ok: false,
        exitCode: -1,
        stdout,
        stderr,
        timedOut,
        error: err?.message || String(err),
        ...(typeof err?.code === 'string' && err.code ? { errorCode: err.code } : {})
      });
    });

    child.once('close', code => {
      const exitCode = typeof code === 'number' ? code : -1;
      finish({
        ok: !timedOut && exitCode === 0,
        exitCode,
        stdout,
        stderr,
        timedOut,
        error: timedOut ? `Timed out after ${timeoutMs}ms` : ''
      });
    });
  });
}

function addStaticCandidates(addCandidate, { home, env, platform }) {
  const binName = platform === 'win32' ? 'qodercli.exe' : 'qodercli';
  addCandidate(join(home, '.local', 'bin', binName), false, true);
  addCandidate(join(home, '.qoder', 'bin', binName), false, true);
  addCandidate(join('/opt/homebrew/bin', binName), false, true);
  addCandidate(join('/usr/local/bin', binName), false, true);
  if (platform === 'win32') {
    const localAppData = (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
      ? env.LOCALAPPDATA.trim()
      : join(home, 'AppData', 'Local');
    addCandidate(join(localAppData, 'Qoder', 'bin', 'qodercli.exe'), false, true);
  }
}

export async function detectQoderBinary({
  force = false,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  spawnFn = spawn,
  now = () => Date.now(),
  existsSyncFn = existsSync,
  accessSyncFn = accessSync,
  statSyncFn = statSync
} = {}) {
  // Cache only for the default dependency set so injected probes always run fresh.
  const usingDefaults = spawnFn === spawn && env === process.env && home === homedir();
  const cacheKey = buildQoderCacheKey({ platform, home, env });
  if (usingDefaults && !force) {
    const cached = binaryCache.get(cacheKey);
    if (cached && now() - cached.at < cached.ttlMs) {
      return { ...cached.value };
    }
  }

  const childEnv = buildQoderChildEnv(env, { home });
  const candidates = [];
  const seen = new Set();
  const addCandidate = (binPath, fromPath, checkExists) => {
    const trimmed = typeof binPath === 'string' ? binPath.trim() : '';
    if (!trimmed) return;
    const dedupKey = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    candidates.push({ path: trimmed, fromPath: Boolean(fromPath), checkExists: Boolean(checkExists) });
  };

  const envBin = typeof env?.QODER_CLI_PATH === 'string' ? env.QODER_CLI_PATH.trim() : '';
  if (envBin) {
    const hasSeparator = envBin.includes('/') || envBin.includes('\\');
    addCandidate(envBin, false, hasSeparator);
  }

  const pathValue = env?.PATH || env?.Path || env?.path || '';
  const pathSeparator = platform === 'win32' ? ';' : ':';
  const pathDirs = pathValue.split(pathSeparator).map(dir => dir.trim()).filter(Boolean);
  const pathNames = platform === 'win32' ? ['qodercli.exe', 'qodercli'] : ['qodercli'];
  for (const dir of pathDirs) {
    for (const name of pathNames) {
      addCandidate(join(dir, name), true, true);
    }
  }

  addStaticCandidates(addCandidate, { home, env, platform });

  let probeError = '';
  for (const candidate of candidates) {
    if (candidate.checkExists) {
      const usable = platform === 'win32'
        ? safeExists(existsSyncFn, candidate.path)
        : isExecutablePath(candidate.path, {
          existsSyncFn,
          accessSyncFn,
          statSyncFn
        });
      if (!usable) continue;
    }

    const probe = await execProcess(candidate.path, ['--version'], {
      env: childEnv,
      timeoutMs: QODER_PROBE_TIMEOUT_MS,
      spawnFn
    });

    if (probe && probe.ok === true && probe.exitCode === 0) {
      const detected = {
        available: true,
        path: candidate.path,
        version: parseVersionString(probe.stdout, probe.stderr),
        source: 'qoder-cli',
        fromPath: candidate.fromPath
      };
      if (usingDefaults) {
        binaryCache.set(cacheKey, { at: now(), ttlMs: QODER_BINARY_CACHE_TTL_MS, value: detected });
      }
      return { ...detected };
    }

    if (!probeError && probe && probe.error && probe.errorCode !== 'ENOENT') {
      probeError = probe.error;
    }
  }

  const unavailable = {
    available: false,
    path: '',
    version: '',
    source: '',
    fromPath: false,
    ...(probeError ? { error: probeError } : {})
  };
  if (usingDefaults) {
    binaryCache.set(cacheKey, { at: now(), ttlMs: QODER_UNAVAILABLE_CACHE_TTL_MS, value: unavailable });
  }
  return { ...unavailable };
}

export function parseQoderModelList(stdout = '') {
  const text = typeof stdout === 'string' ? stdout : String(stdout ?? '');
  const models = [];
  const seen = new Set();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(ANSI_RE, '').trim();
    if (!line) continue;
    if (/not logged in/i.test(line)) continue;
    if (/^[-=_*~]+$/.test(line)) continue;

    const slug = line.split(/\s+/)[0];
    if (!slug) continue;
    if (slug.toUpperCase() === 'MODEL') continue;
    if (!isValidQoderModel(slug)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    models.push({
      model: slug,
      displayName: slug,
      isDefault: slug.toLowerCase() === DEFAULT_QODER_MODEL.toLowerCase()
    });
  }

  return models;
}

export async function listQoderModels({
  force = false,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  spawnFn = spawn,
  now = () => Date.now(),
  detectQoderBinaryFn
} = {}) {
  const cacheKey = buildQoderCacheKey({ platform, home, env });
  if (!force) {
    const cached = modelsCache.get(cacheKey);
    if (cached && now() - cached.at < cached.ttlMs) {
      return structuredClone(cached.value);
    }
  }

  const detected = typeof detectQoderBinaryFn === 'function'
    ? await detectQoderBinaryFn({ force, home, env, platform, spawnFn, now })
    : await detectQoderBinary({ force, home, env, platform, spawnFn, now });

  if (!detected?.available) {
    const unavailable = {
      available: false,
      path: '',
      version: '',
      source: '',
      fromPath: false,
      loggedIn: false,
      defaultModel: '',
      models: []
    };
    modelsCache.set(cacheKey, { at: now(), ttlMs: QODER_UNAVAILABLE_CACHE_TTL_MS, value: unavailable });
    return structuredClone(unavailable);
  }

  const childEnv = buildQoderChildEnv(env, { home });
  let result = await execProcess(detected.path, ['--list-models'], {
    env: childEnv,
    timeoutMs: QODER_MODELS_TIMEOUT_MS,
    spawnFn
  });
  let combined = `${result?.stdout || ''}\n${result?.stderr || ''}`;
  if (!result?.ok && /unknown option|unrecognized option|invalid option/i.test(combined)) {
    result = await execProcess(detected.path, ['--model-list'], {
      env: childEnv,
      timeoutMs: QODER_MODELS_TIMEOUT_MS,
      spawnFn
    });
    combined = `${result?.stdout || ''}\n${result?.stderr || ''}`;
  }

  if (/not logged in/i.test(combined)) {
    const payload = {
      available: true,
      path: detected.path,
      version: detected.version || '',
      source: detected.source || 'qoder-cli',
      fromPath: Boolean(detected.fromPath),
      loggedIn: false,
      defaultModel: '',
      models: [],
      error: 'Qoder CLI is not logged in. Run qodercli login to authenticate.'
    };
    modelsCache.set(cacheKey, { at: now(), ttlMs: QODER_UNAVAILABLE_CACHE_TTL_MS, value: payload });
    return structuredClone(payload);
  }

  const models = parseQoderModelList(result?.stdout || '');
  const autoMatch = models.find(entry => entry.model.toLowerCase() === DEFAULT_QODER_MODEL.toLowerCase());
  const defaultModel = autoMatch?.model || models[0]?.model || DEFAULT_QODER_MODEL;
  const error = !result?.ok
    ? truncateText(result?.error || result?.stderr || 'qodercli --list-models failed', 500)
    : '';

  const payload = {
    available: true,
    path: detected.path,
    version: detected.version || '',
    source: detected.source || 'qoder-cli',
    fromPath: Boolean(detected.fromPath),
    loggedIn: !error || models.length > 0,
    defaultModel,
    models,
    ...(error ? { error } : {})
  };
  const ttlMs = error ? QODER_UNAVAILABLE_CACHE_TTL_MS : QODER_MODELS_CACHE_TTL_MS;
  modelsCache.set(cacheKey, { at: now(), ttlMs, value: payload });
  return structuredClone(payload);
}

export function buildQoderResumeCommand({ binPath = '', fromPath = false, sessionId = '' } = {}) {
  if (!isValidQoderSessionId(sessionId)) return '';
  if (fromPath) {
    return `qodercli -r ${sessionId}`;
  }
  const cleanBin = typeof binPath === 'string' ? binPath.trim() : '';
  const quotedBin = cleanBin
    ? `"${cleanBin.replaceAll('"', '\\"')}"`
    : 'qodercli';
  return `${quotedBin} -r ${sessionId}`;
}

export function buildQoderExecArgs({
  prompt,
  mode = 'worker',
  model = '',
  cwd = '',
  permission = 'read-only',
  reasoningEffort = '',
  sessionId = ''
} = {}) {
  const args = ['-p', '-o', 'stream-json'];

  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (cleanModel && cleanModel !== 'default') {
    args.push('-m', cleanModel);
  } else {
    args.push('-m', DEFAULT_QODER_MODEL);
  }

  if (typeof cwd === 'string' && cwd) {
    args.push('-w', cwd);
  }

  const cleanEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '';
  if (cleanEffort) {
    args.push('--reasoning-effort', cleanEffort);
  }

  if (typeof sessionId === 'string' && sessionId && isValidQoderSessionId(sessionId)) {
    args.push('-r', sessionId);
  }

  if (mode === 'ask') {
    args.push('--permission-mode', 'dont_ask', '--tools', '');
  } else if (permission === 'workspace-write') {
    args.push(
      '--permission-mode', 'accept_edits',
      '--tools', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit'
    );
  } else if (permission === 'workspace-exec') {
    args.push(
      '--permission-mode', 'bypass_permissions',
      '--tools', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit', 'Bash'
    );
  } else if (permission === 'full-access') {
    args.push('--permission-mode', 'bypass_permissions');
  } else {
    args.push('--permission-mode', 'dont_ask', '--tools', 'Read', 'Glob', 'Grep');
  }

  args.push('--', String(prompt ?? ''));
  return args;
}

function normalizeRelativeFilePath(cwd, filePath) {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw) return '';
  if (isAbsolute(raw) && cwd) {
    try {
      const rel = relative(resolve(cwd), resolve(raw)).replaceAll('\\', '/');
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
    } catch {}
  }
  return raw.replaceAll('\\', '/').replace(/^\.\//, '');
}

function toCount(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = toCount(raw.input_tokens ?? raw.inputTokens);
  const outputTokens = toCount(raw.output_tokens ?? raw.outputTokens);
  const cachedInputTokens = toCount(
    raw.cache_read_input_tokens
    ?? raw.cached_input_tokens
    ?? raw.cachedInputTokens
    ?? raw.cacheReadInputTokens
  );
  const rawTotal = toCount(raw.total_tokens ?? raw.totalTokens);
  const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens;

  const usage = { inputTokens, outputTokens, cachedInputTokens, totalTokens };
  const ratio = raw.context_usage_ratio ?? raw.contextUsageRatio;
  if (typeof ratio === 'number' && Number.isFinite(ratio)) {
    usage.contextUsageRatio = ratio;
  }
  return usage;
}

function pickModelUsage(modelUsage) {
  if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) {
    return { model: '', contextWindow: null, usage: null };
  }

  let best = null;
  for (const [name, info] of Object.entries(modelUsage)) {
    if (!name || name === '<synthetic>' || !info || typeof info !== 'object') continue;
    const outputTokens = toCount(info.output_tokens ?? info.outputTokens);
    const rawContext = info.contextWindow ?? info.context_window ?? info.max_tokens ?? info.maxTokens;
    const contextWindow = (typeof rawContext === 'number' && Number.isFinite(rawContext) && rawContext > 0)
      ? Math.floor(rawContext)
      : null;
    const entry = { name, outputTokens, contextWindow, info };
    if (!best || entry.outputTokens > best.outputTokens) best = entry;
  }

  if (!best) return { model: '', contextWindow: null, usage: null };
  return {
    model: best.name || '',
    contextWindow: best.contextWindow,
    usage: normalizeUsage(best.info)
  };
}

function summarizeToolUse(block) {
  const input = block && typeof block.input === 'object' && block.input ? block.input : {};
  for (const key of ['description', 'command', 'file_path', 'path', 'notebook_path', 'filePath', 'pattern', 'query', 'url']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) {
      return truncateText(value.trim(), MAX_TOOL_DETAIL_CHARS);
    }
  }
  return typeof block?.name === 'string' ? block.name : '';
}

export async function runQoderExec({
  binPath,
  fromPath = false,
  prompt,
  mode = 'worker',
  cwd = process.cwd(),
  permission = 'read-only',
  model = '',
  reasoningEffort = '',
  sessionId = '',
  timeoutMs = 1_800_000,
  idleTimeoutMs = DEFAULT_QODER_IDLE_TIMEOUT_MS,
  signal,
  home = homedir(),
  env = process.env,
  now = () => Date.now(),
  spawnFn = spawn,
  onStepUpdate
} = {}) {
  if (typeof binPath !== 'string' || !binPath.trim() || CONTROL_CHARS_RE.test(binPath)) {
    throw makeCodedError('invalid-qoder-binary', 'Valid Qoder binary path is required');
  }

  const cleanBin = binPath.trim();
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (cleanModel && cleanModel !== 'default' && !isValidQoderModel(cleanModel)) {
    throw makeCodedError('invalid-model', `Invalid Qoder model: ${cleanModel}`);
  }

  if (signal?.aborted) throw createAbortError(signal.reason);

  const cleanSessionId = typeof sessionId === 'string' && isValidQoderSessionId(sessionId) ? sessionId : '';
  const cleanEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '';
  const args = buildQoderExecArgs({
    prompt,
    mode,
    model: cleanModel,
    cwd,
    permission,
    reasoningEffort: cleanEffort,
    sessionId: cleanSessionId
  });
  const childEnv = buildQoderChildEnv(env, { home });

  return await new Promise((resolvePromise, rejectPromise) => {
    const startedAt = now();
    let settled = false;
    let timedOut = false;
    let stalledOut = false;
    let aborted = false;
    let totalTimer = null;
    let idleTimer = null;
    let onAbort = null;
    let child = null;
    let stdoutBuf = '';
    let stderrText = '';
    let lastActivityAt = startedAt;

    let qoderSessionId = cleanSessionId;
    let resumeCommand = cleanSessionId
      ? buildQoderResumeCommand({ binPath: cleanBin, fromPath, sessionId: cleanSessionId })
      : '';
    let resolvedModel = (cleanModel && cleanModel !== 'default') ? cleanModel : DEFAULT_QODER_MODEL;
    let phase = 'starting';
    let resultText = '';
    const assistantTextParts = [];
    const steps = [];
    const touchedMap = new Map();
    let toolCounter = 0;

    let usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };
    let contextWindow = null;
    let resultDurationMs = null;
    let resultIsError = false;
    let resultErrors = [];

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      if (idleTimer) clearInterval(idleTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(value);
    };

    const terminate = () => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      const killTimer = setTimeout(() => {
        if (child && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, QODER_KILL_GRACE_MS);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    };

    const buildTouchedFiles = () => [...touchedMap.values()].map(entry => ({ ...entry }));

    const emitUpdate = eventType => {
      if (typeof onStepUpdate !== 'function') return;
      try {
        onStepUpdate({
          eventType,
          qoderSessionId,
          resumeCommand,
          phase,
          steps: steps.map(step => ({ ...step })),
          text: (resultText || assistantTextParts.join('\n')).trim(),
          usage: { ...usage },
          contextWindow,
          touchedFiles: buildTouchedFiles(),
          durationMs: Math.max(0, now() - startedAt)
        });
      } catch {}
    };

    const applySessionId = rawId => {
      if (typeof rawId !== 'string' || !isValidQoderSessionId(rawId)) return;
      qoderSessionId = rawId;
      resumeCommand = buildQoderResumeCommand({ binPath: cleanBin, fromPath, sessionId: rawId });
    };

    const applyModel = rawModel => {
      if (typeof rawModel === 'string' && rawModel.trim()) {
        resolvedModel = rawModel.trim();
      }
    };

    const handleAssistant = event => {
      const message = event.message && typeof event.message === 'object' ? event.message : event;
      const content = Array.isArray(message.content)
        ? message.content
        : (typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : []);

      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          assistantTextParts.push(block.text);
          continue;
        }
        if (block.type !== 'tool_use') continue;

        const toolName = typeof block.name === 'string' ? block.name : '';
        toolCounter += 1;
        steps.push({
          id: String(block.id || `qoder_tool_${toolCounter}`),
          type: 'tool',
          tool: toolName,
          status: 'completed',
          detail: summarizeToolUse(block)
        });

        if (EDIT_TOOL_NAMES.has(toolName)) {
          const input = block.input && typeof block.input === 'object' ? block.input : {};
          const rawPath = input.file_path ?? input.path ?? input.notebook_path ?? input.filePath;
          const relPath = normalizeRelativeFilePath(cwd, rawPath);
          if (relPath && !touchedMap.has(relPath)) {
            touchedMap.set(relPath, { path: relPath, added: 0, removed: 0 });
          }
        }
      }

      applyModel(message.model);
      const normalized = normalizeUsage(message.usage);
      if (normalized && (normalized.inputTokens > 0 || normalized.outputTokens > 0 || normalized.totalTokens > 0)) {
        usage = normalized;
      }

      phase = content.some(block => block && block.type === 'tool_use') ? 'tool' : 'thinking';
      emitUpdate('assistant');
    };

    const handleResult = event => {
      applySessionId(event.session_id ?? event.sessionId);

      if (typeof event.result === 'string') {
        resultText = event.result;
      }

      resultIsError = event.is_error === true || event.isError === true;
      if (Array.isArray(event.errors)) {
        resultErrors = event.errors
          .map(entry => (typeof entry === 'string' ? entry : (entry?.message || entry?.error || '')))
          .filter(Boolean);
      } else if (typeof event.errors === 'string' && event.errors) {
        resultErrors = [event.errors];
      }
      if (!resultIsError && resultErrors.length > 0) resultIsError = true;

      const modelUsage = event.modelUsage ?? event.model_usage;
      const picked = pickModelUsage(modelUsage);
      if (picked.model) resolvedModel = picked.model;
      if (picked.contextWindow) contextWindow = picked.contextWindow;

      const normalized = normalizeUsage(event.usage);
      if (normalized && (normalized.inputTokens > 0 || normalized.outputTokens > 0 || normalized.totalTokens > 0)) {
        usage = normalized;
      } else if (picked.usage) {
        usage = picked.usage;
      }

      if (Number.isFinite(event.duration_ms)) resultDurationMs = Math.max(0, Math.round(event.duration_ms));
      else if (Number.isFinite(event.durationMs)) resultDurationMs = Math.max(0, Math.round(event.durationMs));

      phase = resultIsError ? 'failed' : 'completed';
      emitUpdate('result');
    };

    const handleEvent = event => {
      if (!event || typeof event !== 'object') return;
      const type = typeof event.type === 'string' ? event.type : '';

      if (type === 'system' && event.subtype === 'init') {
        applySessionId(event.session_id ?? event.sessionId);
        applyModel(event.model ?? event.model_name);
        phase = 'thinking';
        emitUpdate('system.init');
        return;
      }

      if (type === 'assistant') {
        handleAssistant(event);
        return;
      }

      if (type === 'result') {
        handleResult(event);
      }
    };

    const handleLine = rawLine => {
      const line = rawLine.trim();
      if (!line) return;
      try {
        handleEvent(JSON.parse(line));
      } catch {
        // Ignore non-JSON log lines emitted alongside stream-json.
      }
    };

    const complete = (code, termSignal) => {
      if (settled) return;

      const trailing = stdoutBuf.trim();
      if (trailing) handleLine(trailing);
      stdoutBuf = '';

      const durationMs = (typeof resultDurationMs === 'number' && resultDurationMs >= 0)
        ? resultDurationMs
        : Math.max(0, now() - startedAt);

      if (aborted) {
        finish(createAbortError(signal?.reason));
        return;
      }
      if (timedOut) {
        finish(makeCodedError('TIMEOUT', `Qoder timed out after ${timeoutMs}ms`));
        return;
      }
      if (stalledOut) {
        finish(makeCodedError('TIMEOUT', `Qoder stalled with no output for ${idleTimeoutMs}ms`));
        return;
      }
      // A terminating signal is never masked by a null/zero exit code.
      if (termSignal) {
        finish(makeCodedError(
          'qoder-failed',
          `Qoder process terminated by signal ${termSignal}`,
          { exitCode: code, signal: termSignal }
        ));
        return;
      }

      if (resultIsError) {
        const detail = resultErrors.join('; ') || resultText || 'Qoder reported an error';
        finish(makeCodedError('qoder-failed', truncateText(detail, 500), { exitCode: code }));
        return;
      }

      const exitCode = Number.isInteger(code) ? code : 1;
      if (exitCode !== 0) {
        const detail = stderrText.trim() || (resultErrors.length ? resultErrors.join('; ') : '') || `Qoder exited with code ${exitCode}`;
        finish(makeCodedError('qoder-failed', truncateText(detail, 500), { exitCode }));
        return;
      }

      if (contextWindow !== null) delete usage.contextUsageRatio;
      const speedTps = (durationMs > 0 && usage.outputTokens > 0)
        ? Math.round((usage.outputTokens / (durationMs / 1000)) * 10) / 10
        : null;

      finish(null, {
        ok: true,
        qoderSessionId,
        resumeCommand,
        resolvedModel,
        text: (resultText || assistantTextParts.join('\n')).trim(),
        steps,
        touchedFiles: buildTouchedFiles(),
        usage,
        contextWindow,
        speedTps,
        durationMs
      });
    };

    onAbort = () => {
      aborted = true;
      terminate();
    };

    try {
      child = spawnFn(cleanBin, args, {
        cwd: cwd || undefined,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      finish(makeCodedError('qoder-failed', `Failed to spawn Qoder: ${err?.message || err}`));
      return;
    }

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      totalTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      if (typeof totalTimer.unref === 'function') totalTimer.unref();
    }

    if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
      idleTimer = setInterval(() => {
        if (settled || timedOut || aborted || stalledOut) return;
        if (now() - lastActivityAt >= idleTimeoutMs) {
          stalledOut = true;
          terminate();
        }
      }, QODER_IDLE_CHECK_INTERVAL_MS);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        lastActivityAt = now();
        stdoutBuf += chunk;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      });
    }

    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        lastActivityAt = now();
        if (stderrText.length < MAX_STDERR_CHARS) {
          stderrText += chunk.slice(0, MAX_STDERR_CHARS - stderrText.length);
        }
      });
    }

    child.once('error', err => {
      finish(makeCodedError('qoder-failed', `Qoder process error: ${err?.message || err}`, {
        ...(typeof err?.code === 'string' && err.code ? { exitCode: err.code } : {})
      }));
    });

    child.once('close', (code, termSignal) => complete(code, termSignal));
  });
}
