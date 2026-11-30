import { createHash, randomBytes } from 'node:crypto';
import { estimateModelContextWindow, parseContextWindowInput, resolveEffectiveContextWindow } from './model-context.mjs';
import { createContextProjection, estimateContextTokens, getMessageToolCallList, isContextOverflow } from './external-compaction.mjs';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import path, { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { atomicWriteFile, atomicWriteJson } from './atomic-fs.mjs';
import * as aiProvider from './ai-provider.mjs';
import { createAiProvidersStore, parseModelRef } from './ai-providers-store.mjs';
import {
  buildCodexResumeCommand,
  isValidCodexModel,
  isValidCodexSessionId,
  isValidReasoningEffort,
  listCodexModels,
  runCodexExec,
  spawnManagedProcess
} from './codex-bridge.mjs';

export const EXTERNAL_PERMISSIONS = Object.freeze(['read-only', 'workspace-write', 'workspace-exec']);

const PERMISSION_RANK = Object.freeze({
  'read-only': 0,
  'workspace-write': 1,
  'workspace-exec': 2
});

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const EXEC_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/;
const WINDOWS_DEVICE_RE = /^(?:\\\\|\/\/)[.?](?:\\|\/)/;
const WINDOWS_DRIVE_ABSOLUTE_RE = /^[a-z]:[\\/]/i;

const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 48 * 1024;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_OUTPUT_BYTES = 32 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 32 * 1024;
const MAX_RECENT_WORKERS = 40;
const MAX_THINKING_CHARS = 24 * 1024;
const MAX_STEP_TEXT_CHARS = 64 * 1024;
const MAX_TOOL_OUTPUT_PREVIEW_CHARS = 12 * 1024;
const MAX_TOOL_ARG_PREVIEW_CHARS = 4096;
const DEFAULT_MAX_STEPS = 0;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const MAX_EXEC_TIMEOUT_MS = 120_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_SYNC_TIMEOUT_MS = 0;
const DEFAULT_ASYNC_TIMEOUT_MS = 0;
const DEFAULT_ASK_TIMEOUT_MS = 300_000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 300_000;
const DEFAULT_TURN_IDLE_TIMEOUT_MS = 180_000;
const MAX_LLM_TURN_RETRIES = 2;
const STREAM_PERSIST_INTERVAL_MS = 600;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524, 529]);
const MAX_WAIT_MS = 120_000;
const MAX_CONCURRENT_ACTIVE_RUNS = 32;
export const MAX_WORKER_STATUS_BATCH = 50;
const WAIT_POLL_INTERVAL_MS = 350;
const WAIT_PROGRESS_INTERVAL_MS = 3000;
const MAX_COMPLETED_CACHE = 64;
const EWMA_ALPHA = 0.3;
const ABORT_POLL_MS = 250;
const LIVE_STATUS_LOCK_TIMEOUT_MS = 2500;
const LIVE_STATUS_LOCK_BACKOFF_MS = 15;
const STATUS_LOCK_WRITE_GRACE_MS = 1_500;
const STATUS_LOCK_REAP_TTL_MS = 5_000;
const LIVE_STATUS_FINALIZE_ATTEMPTS = 3;
const SYNC_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const FINAL_WORKER_STATUSES = new Set(['completed', 'failed', 'timeout', 'aborted']);
const TERMINAL_WORKER_STATUSES = new Set([...FINAL_WORKER_STATUSES, 'stale']);

const DEFAULT_SKIP_DIRS = new Set(['.git', 'node_modules']);
const READ_ONLY_TOOL_NAMES = new Set(['list_dir', 'glob_files', 'search_files', 'read_file']);

const DISABLED_ERROR_MESSAGE = 'Powertools external subagents are disabled in Settings.';

const EXEC_SECRET_KEY_RE = /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|AUTH)(?:$|_)|^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE_API|AWS|AZURE|GITHUB|GH|NPM|PYPI|STRIPE|SLACK|DISCORD|TELEGRAM|DATABASE_URL|REDIS_URL|MONGO)/i;

const DESTRUCTIVE_CMD_PATTERNS = [
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/|~|\$HOME|[A-Za-z]:[\\/])(?:\s|$|[;&|])/i,
  /\brm\s+-[a-z]*f[a-z]*r[a-z]*\s+(?:\/|~|\$HOME|[A-Za-z]:[\\/])(?:\s|$|[;&|])/i,
  /\b(?:mkfs(?:\.[a-z0-9]+)?|fdisk|parted|diskpart|bcdedit|shutdown|reboot|poweroff|halt)\b/i,
  /\bformat\s+[a-z]:/i,
  /\breg\s+delete\b/i,
  /\b(?:del|erase)\s+\/[a-z\s]*[sq][a-z\s]*\s+[a-z]:[\\/]/i,
  /\b(?:rd|rmdir)\s+\/[a-z\s]*[sq][a-z\s]*\s+[a-z]:[\\/]/i,
  /\bdd\s+if=/i,
  /\bchmod\s+-R\s+777\s+\/(?:\s|$|[;&|])/i
];

function makeCodedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function normalizeMaxSteps(maxSteps) {
  const steps = typeof maxSteps === 'number' || typeof maxSteps === 'string' ? Number(maxSteps) : 0;
  return Number.isFinite(steps) && steps > 0 ? Math.floor(steps) : 0;
}

function normalizeWorkerTimeout(timeoutMs, fallback) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.floor(timeoutMs)) : fallback;
}

function isAbortError(err) {
  return err?.code === 'ABORT_ERR' || err?.name === 'AbortError';
}

function isTimeoutError(err) {
  return err?.code === 'TIMEOUT' || err?.name === 'TimeoutError';
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.code === 'ABORT_ERR') return reason;
  const message = reason instanceof Error ? reason.message : reason;
  return makeCodedError('ABORT_ERR', typeof message === 'string' && message ? message : 'Operation aborted', { name: 'AbortError' });
}

function getSignalInterruption(signal) {
  const reason = signal.reason;
  if (isTimeoutError(reason)) {
    return reason.code === 'TIMEOUT'
      ? reason
      : makeCodedError('TIMEOUT', reason.message || 'Operation timed out', { name: 'TimeoutError' });
  }
  return createAbortError(reason);
}

function workerErrorCode(status, err) {
  if (status === 'aborted') return 'ABORTED';
  if (status === 'timeout') return 'TIMEOUT';
  return err?.code || 'worker-failed';
}

async function runWithWorkerBudget(run, options, label) {
  const { signal, now = Date.now, timeoutMs = DEFAULT_SYNC_TIMEOUT_MS } = options;
  const budget = normalizeWorkerTimeout(timeoutMs, 0);
  const startedAt = now();
  const deadline = budget > 0 ? startedAt + budget : 0;
  const controller = new AbortController();
  const onAbort = () => controller.abort(getSignalInterruption(signal));
  const expire = () => controller.abort(makeCodedError('TIMEOUT', `${label} timed out after ${budget}ms`, {
    name: 'TimeoutError'
  }));
  const getRemainingMs = () => {
    // Infinity preserves the independent timeouts of individual tools and retries.
    const remainingMs = deadline ? deadline - now() : Infinity;
    if (remainingMs <= 0) expire();
    if (controller.signal.aborted) throw controller.signal.reason;
    return remainingMs;
  };
  let timer;
  const armDeadline = () => {
    if (controller.signal.aborted) return;
    const remainingMs = deadline - now();
    if (remainingMs <= 0) expire();
    else if (remainingMs > MAX_TIMER_DELAY_MS) timer = setTimeout(armDeadline, MAX_TIMER_DELAY_MS);
    else timer = setTimeout(expire, remainingMs);
  };
  try {
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    if (deadline) armDeadline();
    getRemainingMs();
    return await run(options, { startedAt, deadline, signal: controller.signal, getRemainingMs });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function turnTimeoutMs(remainingMs) {
  // The worker signal enforces the deadline if it exceeds Node's individual timer range.
  return remainingMs <= MAX_TIMER_DELAY_MS ? remainingMs : 0;
}

function awaitWorkerSetup(start, signal) {
  if (signal.aborted) return Promise.reject(getSignalInterruption(signal));
  let started;
  try {
    started = start();
  } catch (err) {
    return Promise.reject(err);
  }
  if (!started || typeof started.then !== 'function') {
    return started;
  }
  return new Promise((resolveSetup, rejectSetup) => {
    const onAbort = () => rejectSetup(getSignalInterruption(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    started.then(
      val => { signal.removeEventListener('abort', onAbort); resolveSetup(val); },
      err => { signal.removeEventListener('abort', onAbort); rejectSetup(err); }
    );
  });
}

function defaultDataDir(home = homedir()) {
  return join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
}

function isValidSessionId(id) {
  return typeof id === 'string' && SAFE_SESSION_ID_RE.test(id.trim());
}

function generateSessionId(prefix = 'ext') {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function sessionIdFromRunId(runId) {
  const sessionId = /^run_[a-f0-9]{16}_(.+)$/.exec(runId)?.[1];
  return isValidSessionId(sessionId) ? sessionId : null;
}

function isValidWorkerId(id) {
  return isValidSessionId(id) || Boolean(sessionIdFromRunId(id));
}

function truncateText(value, maxChars) {
  const str = typeof value === 'string' ? value : String(value ?? '');
  if (str.length <= maxChars) return str;
  return str.slice(0, maxChars);
}

export function resolveEffectivePermission(requested, configured = 'read-only') {
  const safeConfigured = Object.hasOwn(PERMISSION_RANK, configured) ? configured : 'read-only';
  if (requested === undefined || requested === null || requested === '') {
    return safeConfigured;
  }
  const safeRequested = Object.hasOwn(PERMISSION_RANK, requested) ? requested : 'read-only';
  return PERMISSION_RANK[safeRequested] <= PERMISSION_RANK[safeConfigured]
    ? safeRequested
    : safeConfigured;
}

export function readExternalSubagentSettings(dataDir = defaultDataDir()) {
  const fallback = {
    enabled: true,
    externalSubagents: false,
    externalWorkerTarget: '',
    externalPermission: 'read-only',
    externalCodexEffort: ''
  };
  const filePath = join(dataDir, 'settings.json');
  if (!existsSync(filePath)) return fallback;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
    const enabled = raw.enabled !== false;
    const externalSubagents = raw.externalSubagents === true;
    const rawWorker = typeof raw.externalWorkerTarget === 'string' ? raw.externalWorkerTarget.trim() : '';
    const externalWorkerTarget = (rawWorker.length <= 200 && !CONTROL_CHARS_RE.test(rawWorker)) ? rawWorker : '';
    const externalPermission = EXTERNAL_PERMISSIONS.includes(raw.externalPermission)
      ? raw.externalPermission
      : 'read-only';
    const rawEffort = typeof raw.externalCodexEffort === 'string' ? raw.externalCodexEffort.trim() : '';
    const externalCodexEffort = isValidReasoningEffort(rawEffort) ? rawEffort : '';

    return {
      enabled,
      externalSubagents,
      externalWorkerTarget,
      externalPermission,
      externalCodexEffort
    };
  } catch {
    return fallback;
  }
}

export function parseExternalTarget(rawTarget) {
  const trimmed = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  if (!trimmed) return { kind: 'empty', raw: '', canonical: '' };
  if (CONTROL_CHARS_RE.test(trimmed) || trimmed.length > 200) {
    return { kind: 'invalid', raw: trimmed, canonical: '', error: 'Target contains invalid characters or exceeds 200 characters' };
  }
  if (trimmed === 'cli::codex' || trimmed.startsWith('cli::')) {
    return {
      kind: 'invalid',
      raw: trimmed,
      canonical: '',
      error: 'Legacy cli:: targets are not supported; use codex::default, codex::<model>, or <providerId>::<model>'
    };
  }

  if (trimmed.startsWith('codex::')) {
    // Preserve EXACT case-sensitive model slug
    const slug = trimmed.slice('codex::'.length).trim();
    if (!slug) {
      return {
        kind: 'invalid',
        raw: trimmed,
        canonical: '',
        error: 'Codex target must be codex::default or codex::<model>'
      };
    }
    if (slug === 'default') {
      return {
        kind: 'codex',
        providerId: 'codex',
        model: '',
        isDefault: true,
        raw: trimmed,
        canonical: 'codex::default'
      };
    }
    if (!isValidCodexModel(slug)) {
      return {
        kind: 'invalid',
        raw: trimmed,
        canonical: '',
        error: `Invalid Codex model slug: ${slug}`
      };
    }
    return {
      kind: 'codex',
      providerId: 'codex',
      model: slug,
      isDefault: false,
      raw: trimmed,
      canonical: `codex::${slug}`
    };
  }

  const { providerId, model } = parseModelRef(trimmed);
  if (!providerId || !model) {
    return {
      kind: 'invalid',
      raw: trimmed,
      canonical: '',
      error: 'Target must be <providerId>::<model> or codex::<model>'
    };
  }
  return {
    kind: 'api',
    providerId,
    model,
    raw: trimmed,
    canonical: `${providerId}::${model}`
  };
}

function isPathInsideRoot(realRoot, targetPath, pathOps = path) {
  const rootCmp = pathOps === win32 ? realRoot.toLowerCase() : realRoot;
  const targetCmp = pathOps === win32 ? targetPath.toLowerCase() : targetPath;
  const rel = pathOps.relative(rootCmp, targetCmp);
  return !rel || (rel !== '..' && !rel.startsWith('..' + pathOps.sep) && !pathOps.isAbsolute(rel));
}

export function resolveSafeWorkspacePath(workspaceRoot, relOrAbsPath = '.') {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw makeCodedError('invalid-workspace', 'Workspace root is required');
  }
  let realRoot;
  try {
    realRoot = realpathSync(workspaceRoot);
  } catch {
    throw makeCodedError('invalid-workspace', 'Workspace root does not exist');
  }
  if (!statSync(realRoot).isDirectory()) {
    throw makeCodedError('invalid-workspace', 'Workspace root must be a directory');
  }

  if (relOrAbsPath === undefined || relOrAbsPath === null || relOrAbsPath === '' || relOrAbsPath === '.') {
    return realRoot;
  }
  if (typeof relOrAbsPath !== 'string') {
    throw makeCodedError('invalid-path', 'Path must be a string');
  }
  if (relOrAbsPath.includes('\0')) {
    throw makeCodedError('invalid-path', 'Path contains null byte');
  }
  if (WINDOWS_DEVICE_RE.test(relOrAbsPath)) {
    throw makeCodedError('PATH_ESCAPE', 'Windows device paths are forbidden');
  }
  if (relOrAbsPath.startsWith('\\\\') || relOrAbsPath.startsWith('//')) {
    throw makeCodedError('PATH_ESCAPE', 'UNC network paths are forbidden');
  }

  const candidate = isAbsolute(relOrAbsPath)
    ? resolve(relOrAbsPath)
    : resolve(realRoot, relOrAbsPath);

  if (!isPathInsideRoot(realRoot, candidate)) {
    throw makeCodedError('PATH_ESCAPE', `Path escapes workspace root: ${relOrAbsPath}`);
  }

  let candidateLstat = null;
  try {
    candidateLstat = lstatSync(candidate);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (candidateLstat) {
    let realTarget;
    try {
      realTarget = realpathSync(candidate);
    } catch {
      throw makeCodedError('PATH_ESCAPE', `Dangling or unresolvable symlink rejected: ${relOrAbsPath}`);
    }
    if (!isPathInsideRoot(realRoot, realTarget)) {
      throw makeCodedError('PATH_ESCAPE', `Symlink escapes workspace root: ${relOrAbsPath}`);
    }
    return realTarget;
  }

  // Target does not exist yet: walk up to nearest existing ancestor and verify realpath
  let cursor = dirname(candidate);
  while (true) {
    let st = null;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (st) {
      let realAncestor;
      try {
        realAncestor = realpathSync(cursor);
      } catch {
        throw makeCodedError('PATH_ESCAPE', `Dangling symlink ancestor rejected: ${relOrAbsPath}`);
      }
      if (!isPathInsideRoot(realRoot, realAncestor)) {
        throw makeCodedError('PATH_ESCAPE', `Parent symlink escapes workspace root: ${relOrAbsPath}`);
      }
      const tail = relative(cursor, candidate);
      const finalPath = resolve(realAncestor, tail);
      if (!isPathInsideRoot(realRoot, finalPath)) {
        throw makeCodedError('PATH_ESCAPE', `Resolved path escapes workspace root: ${relOrAbsPath}`);
      }
      return finalPath;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      throw makeCodedError('PATH_ESCAPE', `Cannot resolve workspace path: ${relOrAbsPath}`);
    }
    cursor = parent;
  }
}

function isBlockedWritePath(realRoot, targetPath) {
  const rel = relative(realRoot, targetPath).replaceAll('\\', '/');
  const lower = process.platform === 'win32' ? rel.toLowerCase() : rel;
  return lower === '.git' || lower.startsWith('.git/') || lower.split('/').includes('.git');
}

export function buildScrubbedExecEnv(baseEnv = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    if (EXEC_SECRET_KEY_RE.test(key)) continue;
    out[key] = String(value);
  }
  out.NO_COLOR = '1';
  return out;
}

function splitLinesForDiff(text) {
  if (!text) return [];
  const normalized = String(text).replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

export function computeLineDiffStats(beforeText = '', afterText = '') {
  if (beforeText === afterText) return { addedLines: 0, removedLines: 0 };
  const a = splitLinesForDiff(beforeText);
  const b = splitLinesForDiff(afterText);
  if (a.length === 0) return { addedLines: b.length, removedLines: 0 };
  if (b.length === 0) return { addedLines: 0, removedLines: a.length };

  // Trim identical prefix & suffix so LCS operates only on the changed middle window.
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start += 1;

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const m = midA.length;
  const n = midB.length;
  if (m === 0) return { addedLines: n, removedLines: 0 };
  if (n === 0) return { addedLines: 0, removedLines: m };

  let common = 0;
  if (m * n <= 400_000) {
    let prev = new Int32Array(n + 1);
    let curr = new Int32Array(n + 1);
    for (let i = 1; i <= m; i++) {
      const lineA = midA[i - 1];
      for (let j = 1; j <= n; j++) {
        if (lineA === midB[j - 1]) {
          curr[j] = prev[j - 1] + 1;
        } else {
          curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
        }
      }
      const swap = prev;
      prev = curr;
      curr = swap;
      curr.fill(0);
    }
    common = prev[n];
  } else {
    const counts = new Map();
    for (const line of midA) {
      counts.set(line, (counts.get(line) || 0) + 1);
    }
    for (const line of midB) {
      const c = counts.get(line) || 0;
      if (c > 0) {
        common += 1;
        counts.set(line, c - 1);
      }
    }
  }

  return {
    addedLines: Math.max(0, n - common),
    removedLines: Math.max(0, m - common)
  };
}

function escapeRegexChar(ch) {
  return ch.replace(/[.+^$()|[\]\\]/g, '\\$&');
}

function compileGlobSegment(seg) {
  let out = '';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === '*') {
      if (seg[i + 1] === '*') {
        if (seg[i + 2] === '/') {
          out += '(?:.+/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '{') {
      const closeIdx = seg.indexOf('}', i + 1);
      if (closeIdx !== -1 && !seg.slice(i + 1, closeIdx).includes('{')) {
        const inner = seg.slice(i + 1, closeIdx);
        const parts = inner.split(',').map(p => compileGlobSegment(p));
        out += `(?:${parts.join('|')})`;
        i = closeIdx;
      } else {
        out += '\\{';
      }
    } else {
      out += escapeRegexChar(ch);
    }
  }
  return out;
}

export function globToRegExp(pattern) {
  const normalized = String(pattern || '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || normalized.includes('\0') || CONTROL_CHARS_RE.test(normalized)) {
    throw makeCodedError('invalid-pattern', 'Glob pattern is empty or contains invalid characters');
  }
  const source = `^${compileGlobSegment(normalized)}$`;
  return new RegExp(source, process.platform === 'win32' ? 'i' : '');
}

function assertNotDestructiveCommand(fullCommand) {
  const full = String(fullCommand || '').trim();
  for (const re of DESTRUCTIVE_CMD_PATTERNS) {
    if (re.test(full)) {
      throw makeCodedError('command-blocked', 'Destructive host-wide command is blocked');
    }
  }
}

export function* resolveWindowsShells(workspaceRoot, env, { realpath = realpathSync.native, stat = statSync } = {}) {
  const envKeys = Object.keys(env).sort();
  const getEnv = name => {
    const key = envKeys.find(key => key.toUpperCase() === name);
    return key === undefined ? undefined : env[key];
  };
  const isDriveAbsolute = dir => WINDOWS_DRIVE_ABSOLUTE_RE.test(dir);
  const realRoot = realpath(workspaceRoot);
  // 工作区本身若经共享名访问，也无法证明盘符候选不指向同一目录。
  if (!isDriveAbsolute(realRoot)) return;
  const pathDirs = (getEnv('PATH') || '').split(';').map(dir => dir.trim().replace(/^"(.*)"$/, '$1'));
  const pwshDirs = [getEnv('PROGRAMW6432'), getEnv('PROGRAMFILES')].filter(isDriveAbsolute)
    .map(dir => win32.join(dir, 'PowerShell', '7'));
  const systemRoot = getEnv('SYSTEMROOT') || 'C:\\Windows';
  const legacyDirs = isDriveAbsolute(systemRoot)
    ? [win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0')] : [];

  // 只接受盘符绝对路径，且解析后的目录和文件都不能指向 UNC 或工作区。
  for (const [name, standardDirs] of [['pwsh.exe', pwshDirs], ['powershell.exe', legacyDirs]]) {
    for (const dir of [...standardDirs, ...pathDirs]) {
      if (!isDriveAbsolute(dir)) continue;
      const candidate = win32.resolve(dir, name);
      if (isPathInsideRoot(workspaceRoot, candidate, win32) || isPathInsideRoot(realRoot, candidate, win32)) continue;
      try {
        const realDir = realpath(win32.dirname(candidate));
        if (!isDriveAbsolute(realDir) || isPathInsideRoot(realRoot, realDir, win32)) continue;
        const real = realpath(candidate);
        if (!isDriveAbsolute(real) || isPathInsideRoot(realRoot, real, win32)) continue;
        if (stat(real).isFile()) yield real;
      } catch {}
    }
  }
}

function workspaceToolTimeout() {
  return makeCodedError('TIMEOUT', 'Workspace tool deadline expired', { name: 'TimeoutError' });
}

function checkWorkspaceToolBudget(signal, deadline, now) {
  if (signal?.aborted) throw getSignalInterruption(signal);
  const remainingMs = deadline ? deadline - now() : Infinity;
  if (remainingMs <= 0) throw workspaceToolTimeout();
  return remainingMs;
}

function spawnSandboxedProcess({ execCmd, execArgs, workspaceRoot, safeCwd, env, clampedTimeout, deadlineLimited, deadline, now, signal }) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(getSignalInterruption(signal));
      return;
    }
    const startedAt = Date.now();
    let settled = false;
    let timedOut = false;
    let output = '';
    let truncated = false;
    let timer;
    let cleanup;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };

    let child, terminateTree;
    try {
      ({ child, terminate: terminateTree } = spawnManagedProcess(execCmd, execArgs, {
        cwd: safeCwd,
        workspaceRoot,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      }));
    } catch (err) {
      finish(null, {
        ok: false,
        exitCode: -1,
        spawnErrorCode: err?.code || '',
        durationMs: Math.max(0, Date.now() - startedAt),
        output: `Failed to spawn: ${err?.message || err}`
      });
      return;
    }

    const finishClose = code => {
      if (signal?.aborted) {
        finish(getSignalInterruption(signal));
        return;
      }
      if ((timedOut && deadlineLimited) || (deadline && now() >= deadline)) {
        finish(workspaceToolTimeout());
        return;
      }
      finish(null, {
        ok: !timedOut && code === 0,
        exitCode: typeof code === 'number' ? code : 1,
        timedOut,
        ...(timedOut ? { code: 'TIMEOUT' } : {}),
        truncated,
        durationMs: Math.max(0, Date.now() - startedAt),
        output: timedOut ? `${output}\n[Timed out after ${clampedTimeout}ms]`.trim() : output
      });
    };

    const terminate = () => {
      if (settled || cleanup) return;
      clearTimeout(timer);
      cleanup = terminateTree().then(finishClose).catch(finish);
    };

    function onAbort() { terminate(); }
    const onTimeout = () => {
      timedOut = true;
      terminate();
    };

    const appendOutput = chunk => {
      if (output.length >= MAX_EXEC_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const room = MAX_EXEC_OUTPUT_BYTES - output.length;
      if (chunk.length > room) {
        output += chunk.slice(0, room);
        truncated = true;
      } else {
        output += chunk;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', appendOutput);
    child.stderr.on('data', appendOutput);

    child.once('error', err => {
      if (cleanup) return;
      if (signal?.aborted) {
        finish(getSignalInterruption(signal));
        return;
      }
      finish(null, {
        ok: false,
        exitCode: -1,
        spawnErrorCode: err?.code || '',
        durationMs: Math.max(0, Date.now() - startedAt),
        output: `Command failed: ${err?.message || err}`
      });
    });

    child.once('close', code => {
      if (!cleanup) finishClose(code);
    });

    signal?.addEventListener('abort', onAbort, { once: true });
    const timeLeft = Math.min(clampedTimeout - (Date.now() - startedAt), deadline ? deadline - now() : Infinity);
    if (signal?.aborted) onAbort();
    else if (timeLeft <= 0) onTimeout();
    else timer = setTimeout(onTimeout, timeLeft);
  });
}

async function runSandboxedCommand({ workspaceRoot, command, args, cwd = '.', timeoutMs, deadline, now, signal }) {
  checkWorkspaceToolBudget(signal, deadline, now);
  const safeCwd = resolveSafeWorkspacePath(workspaceRoot, cwd);
  if (!statSync(safeCwd).isDirectory()) {
    throw makeCodedError('invalid-path', 'Command cwd must be a directory');
  }

  if (typeof command !== 'string' || !command.trim() || EXEC_CONTROL_CHARS_RE.test(command)) {
    throw makeCodedError('invalid-command', 'Command must be a valid non-empty string');
  }

  const trimmedCmd = command.trim();
  const requestedTimeout = Number(timeoutMs);
  const env = buildScrubbedExecEnv(process.env);
  const spawnCommand = (execCmd, execArgs) => {
    const remainingMs = checkWorkspaceToolBudget(signal, deadline, now);
    const clampedTimeout = Math.min(
      MAX_EXEC_TIMEOUT_MS,
      Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : DEFAULT_EXEC_TIMEOUT_MS,
      remainingMs
    );
    return spawnSandboxedProcess({
      execCmd, execArgs, workspaceRoot, safeCwd, env, clampedTimeout, deadlineLimited: clampedTimeout === remainingMs, deadline, now, signal
    });
  };

  if (Array.isArray(args)) {
    const cleanArgs = args.map(a => String(a ?? ''));
    assertNotDestructiveCommand([trimmedCmd, ...cleanArgs].join(' '));
    const res = await spawnCommand(trimmedCmd, cleanArgs);
    const { spawnErrorCode: _ignored, ...cleanRes } = res;
    return cleanRes;
  }

  assertNotDestructiveCommand(trimmedCmd);

  if (process.platform === 'win32') {
    // Both PowerShell editions decode UTF-16LE without reinterpreting script
    // quotes while parsing the Win32 command line.
    // Parse the user's script independently so using and param stay at its head.
    // Preserve the final command status inside the script block: invoking a
    // script block can otherwise report success for a failed native command.
    const source = Buffer.from(trimmedCmd + '\n\nif (-not $?) { exit 1 }', 'utf16le').toString('base64');
    const script = "$ProgressPreference = 'SilentlyContinue'\n"
      + `& ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${source}'))))\n`
      + 'if (-not $?) { exit 1 }';
    const encodedCommand = Buffer.from(script, 'utf16le').toString('base64');
    const shellArgs = ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encodedCommand];
    let res = { ok: false, exitCode: -1, durationMs: 0, output: 'No Windows PowerShell executable found outside the workspace' };
    for (const winShell of resolveWindowsShells(workspaceRoot, env)) {
      res = await spawnCommand(winShell, shellArgs);
      if (res.spawnErrorCode !== 'ENOENT') break;
    }
    const { spawnErrorCode: _ignored, ...cleanRes } = res;
    return cleanRes;
  }

  const res = await spawnCommand('/bin/sh', ['-c', trimmedCmd]);
  const { spawnErrorCode: _ignored, ...cleanRes } = res;
  return cleanRes;
}

const READ_ONLY_TOOL_DEFS = Object.freeze([
  {
    name: 'list_dir',
    description: 'List files and directories inside the workspace (skips .git and node_modules, max 200 entries).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside workspace (default ".")' },
        maxEntries: { type: 'integer', description: 'Maximum entries to return (default 200)' }
      }
    }
  },
  {
    name: 'glob_files',
    description: 'Find workspace files matching a glob pattern supporting *, **, ?, and {a,b} (skips .git and node_modules, max 200 matches).',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern such as "**/*.mjs" or "src/*.ts"' },
        path: { type: 'string', description: 'Relative directory inside workspace (default ".")' },
        maxResults: { type: 'integer', description: 'Maximum matching files (default 200)' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'search_files',
    description: 'Search text or regex across workspace files returning relPath:line: content (skips binaries, .git, and node_modules).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or regex pattern to search for' },
        path: { type: 'string', description: 'Relative directory or file path (default ".")' },
        isRegex: { type: 'boolean', description: 'Treat query as regular expression (default false)' },
        maxResults: { type: 'integer', description: 'Maximum matches (default 50)' }
      },
      required: ['query']
    }
  },
  {
    name: 'read_file',
    description: 'Read a text file inside the workspace with 1-indexed line numbers (capped at 400 lines / 48KB per read).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside workspace' },
        startLine: { type: 'integer', description: '1-based start line (default 1)' },
        endLine: { type: 'integer', description: '1-based inclusive end line' }
      },
      required: ['path']
    }
  }
]);

const WRITE_TOOL_DEFS = Object.freeze([
  {
    name: 'edit_file',
    description: 'Replace an exact text segment in an existing workspace file and return addedLines/removedLines.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside workspace' },
        target: { type: 'string', description: 'Exact existing text to replace' },
        replacement: { type: 'string', description: 'Replacement text' },
        replaceAll: { type: 'boolean', description: 'Replace all occurrences (default false)' }
      },
      required: ['path', 'target', 'replacement']
    }
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a file inside the workspace and return addedLines/removedLines.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside workspace' },
        content: { type: 'string', description: 'Full file contents' }
      },
      required: ['path', 'content']
    }
  }
]);

const EXEC_TOOL_DEFS = Object.freeze([
  {
    name: 'run_command',
    description: 'Execute a command inside the workspace with a scrubbed environment (32KB output limit, 60s default timeout).',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command string to run inside workspace' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional argument array to invoke command directly' },
        cwd: { type: 'string', description: 'Relative working directory inside workspace (default ".")' },
        timeoutMs: { type: 'integer', description: 'Timeout in ms (default 60000, max 120000)' }
      },
      required: ['command']
    }
  }
]);

export function getWorkspaceToolDefinitions(permission = 'read-only') {
  const perm = resolveEffectivePermission(permission, permission);
  if (perm === 'workspace-exec') {
    return [...READ_ONLY_TOOL_DEFS, ...WRITE_TOOL_DEFS, ...EXEC_TOOL_DEFS];
  }
  if (perm === 'workspace-write') {
    return [...READ_ONLY_TOOL_DEFS, ...WRITE_TOOL_DEFS];
  }
  return [...READ_ONLY_TOOL_DEFS];
}

function isBinaryBuffer(buf) {
  const limit = Math.min(buf.length, 4096);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function recordTouchedFile(touchedFiles, relPath, addedLines = 0, removedLines = 0) {
  if (!touchedFiles || !relPath) return;
  if (touchedFiles instanceof Map) {
    const prev = touchedFiles.get(relPath) || { path: relPath, added: 0, removed: 0 };
    touchedFiles.set(relPath, {
      path: relPath,
      added: prev.added + (Number(addedLines) || 0),
      removed: prev.removed + (Number(removedLines) || 0)
    });
  } else if (touchedFiles instanceof Set) {
    touchedFiles.add(relPath);
  }
}

export async function executeWorkspaceTool({
  name,
  args = {},
  workspaceRoot,
  permission = 'read-only',
  touchedFiles,
  remainingMs = Infinity,
  deadline = 0,
  now = Date.now,
  signal
}) {
  const effectiveDeadline = deadline > 0
    ? deadline
    : (Number.isFinite(remainingMs) && remainingMs > 0 ? now() + remainingMs : 0);
  if (signal?.aborted) throw getSignalInterruption(signal);
  if (remainingMs <= 0 || (effectiveDeadline > 0 && now() >= effectiveDeadline)) {
    throw workspaceToolTimeout();
  }
  const allowedTools = new Set(getWorkspaceToolDefinitions(permission).map(t => t.name));
  if (!allowedTools.has(name)) {
    return {
      ok: false,
      code: 'permission-denied',
      error: `Tool "${name}" is not permitted under "${permission}" permission`
    };
  }

  const realRoot = realpathSync(workspaceRoot);
  const input = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};

  try {
    if (name === 'list_dir') {
      const targetDir = resolveSafeWorkspacePath(realRoot, input.path || '.');
      if (!statSync(targetDir).isDirectory()) {
        return { ok: false, error: 'Target path is not a directory' };
      }
      const maxEntries = Math.min(500, Math.max(1, Number(input.maxEntries) || 200));
      const dirents = readdirSync(targetDir, { withFileTypes: true });
      const entries = [];
      let truncated = false;
      for (const entry of dirents) {
        if (DEFAULT_SKIP_DIRS.has(entry.name)) continue;
        if (entries.length >= maxEntries) {
          truncated = true;
          break;
        }
        entries.push({
          name: entry.name,
          type: entry.isDirectory() ? 'dir' : (entry.isSymbolicLink() ? 'symlink' : 'file')
        });
      }
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)));
      return {
        ok: true,
        path: relative(realRoot, targetDir).replaceAll('\\', '/') || '.',
        entries,
        truncated
      };
    }

    if (name === 'glob_files') {
      const rawPattern = typeof input.pattern === 'string' ? input.pattern.trim() : '';
      if (!rawPattern) return { ok: false, error: 'pattern is required' };
      const regex = globToRegExp(rawPattern);
      const baseDir = resolveSafeWorkspacePath(realRoot, input.path || '.');
      if (!statSync(baseDir).isDirectory()) {
        return { ok: false, error: 'Target path is not a directory' };
      }
      const maxResults = Math.min(500, Math.max(1, Number(input.maxResults) || 200));
      const matches = [];
      const visitedDirs = new Set();
      let truncated = false;

      let scannedCount = 0;
      const walk = async dirPath => {
        if (truncated) return;
        checkWorkspaceToolBudget(signal, effectiveDeadline, now);
        let realDir;
        try { realDir = realpathSync(dirPath); } catch { return; }
        if (visitedDirs.has(realDir)) return;
        visitedDirs.add(realDir);

        let entries;
        try { entries = readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (truncated) return;
          if (++scannedCount % 64 === 0) {
            await new Promise(resolveTick => setImmediate(resolveTick));
            checkWorkspaceToolBudget(signal, effectiveDeadline, now);
          }
          if (DEFAULT_SKIP_DIRS.has(entry.name)) continue;
          const childPath = join(dirPath, entry.name);
          if (entry.isSymbolicLink()) {
            try {
              const resolvedChild = resolveSafeWorkspacePath(realRoot, childPath);
              const st = statSync(resolvedChild);
              if (st.isDirectory()) {
                await walk(resolvedChild);
              } else if (st.isFile()) {
                const relFromBase = relative(baseDir, childPath).replaceAll('\\', '/');
                if (regex.test(relFromBase)) {
                  if (matches.length >= maxResults) {
                    truncated = true;
                    return;
                  }
                  matches.push(relative(realRoot, childPath).replaceAll('\\', '/'));
                }
              }
            } catch (err) {
              if (isAbortError(err) || isTimeoutError(err)) throw err;
              // Skip symlinks outside workspace.
            }
            continue;
          }
          if (entry.isDirectory()) {
            await walk(childPath);
          } else if (entry.isFile()) {
            const relFromBase = relative(baseDir, childPath).replaceAll('\\', '/');
            if (regex.test(relFromBase)) {
              if (matches.length >= maxResults) {
                truncated = true;
                return;
              }
              matches.push(relative(realRoot, childPath).replaceAll('\\', '/'));
            }
          }
        }
      };

      await walk(baseDir);
      checkWorkspaceToolBudget(signal, effectiveDeadline, now);
      matches.sort((a, b) => a.localeCompare(b));
      return {
        ok: true,
        pattern: rawPattern,
        path: relative(realRoot, baseDir).replaceAll('\\', '/') || '.',
        count: matches.length,
        truncated,
        files: matches
      };
    }

    if (name === 'read_file') {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        return { ok: false, error: 'path is required' };
      }
      const targetFile = resolveSafeWorkspacePath(realRoot, input.path);
      const st = statSync(targetFile);
      if (!st.isFile()) return { ok: false, error: 'Target path is not a file' };
      const rawBuf = readFileSync(targetFile);
      if (isBinaryBuffer(rawBuf)) {
        return { ok: false, error: 'Binary file cannot be read as text' };
      }
      const text = rawBuf.toString('utf8');
      const relPath = relative(realRoot, targetFile).replaceAll('\\', '/');
      if (text.length === 0) {
        return {
          ok: true,
          path: relPath,
          totalLines: 0,
          startLine: 1,
          endLine: 0,
          truncated: false,
          content: ''
        };
      }
      const lines = text.split(/\r?\n/);
      const startLine = Math.max(1, Math.floor(Number(input.startLine) || 1));
      if (startLine > lines.length) {
        return {
          ok: true,
          path: relPath,
          totalLines: lines.length,
          startLine,
          endLine: lines.length,
          truncated: false,
          content: ''
        };
      }
      const requestedEnd = (
        input.endLine !== undefined
        && input.endLine !== null
        && Number.isFinite(Number(input.endLine))
        && Number(input.endLine) >= startLine
      )
        ? Math.min(lines.length, Math.floor(Number(input.endLine)))
        : lines.length;
      const cappedEnd = Math.min(requestedEnd, startLine + MAX_READ_LINES - 1);
      let truncated = cappedEnd < requestedEnd;
      let out = '';
      let outBytes = 0;
      let actualEndLine = startLine - 1;
      for (let lineNo = startLine; lineNo <= cappedEnd; lineNo++) {
        const numbered = `${lineNo}: ${lines[lineNo - 1]}\n`;
        const lineBytes = Buffer.byteLength(numbered, 'utf8');
        if (outBytes + lineBytes > MAX_READ_BYTES) {
          truncated = true;
          break;
        }
        out += numbered;
        outBytes += lineBytes;
        actualEndLine = lineNo;
      }
      return {
        ok: true,
        path: relPath,
        totalLines: lines.length,
        startLine,
        endLine: actualEndLine,
        truncated,
        content: out
      };
    }

    if (name === 'search_files') {
      const query = typeof input.query === 'string' ? input.query : '';
      if (!query) return { ok: false, error: 'query is required' };
      const basePath = resolveSafeWorkspacePath(realRoot, input.path || '.');
      const maxResults = Math.min(200, Math.max(1, Number(input.maxResults) || 50));
      let regex = null;
      if (input.isRegex) {
        try {
          regex = new RegExp(query, 'i');
        } catch (err) {
          return { ok: false, error: `Invalid regex: ${err.message}` };
        }
      }
      const queryLower = query.toLowerCase();
      const matches = [];
      const visitedDirs = new Set();
      let outputBytes = 0;
      let truncated = false;

      let scannedCount = 0;
      const scanFile = filePath => {
        if (truncated) return;
        checkWorkspaceToolBudget(signal, effectiveDeadline, now);
        let st;
        try { st = statSync(filePath); } catch { return; }
        if (!st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) return;
        let buf;
        try { buf = readFileSync(filePath); } catch { return; }
        if (isBinaryBuffer(buf)) return;
        const relPath = relative(realRoot, filePath).replaceAll('\\', '/');
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const hit = regex ? regex.test(line) : line.toLowerCase().includes(queryLower);
          if (!hit) continue;
          const entry = `${relPath}:${i + 1}: ${line.slice(0, 300)}`;
          if (matches.length >= maxResults || outputBytes + entry.length > MAX_SEARCH_OUTPUT_BYTES) {
            truncated = true;
            return;
          }
          matches.push(entry);
          outputBytes += entry.length;
        }
      };

      const walk = async dirPath => {
        if (truncated) return;
        checkWorkspaceToolBudget(signal, effectiveDeadline, now);
        let realDir;
        try { realDir = realpathSync(dirPath); } catch { return; }
        if (visitedDirs.has(realDir)) return;
        visitedDirs.add(realDir);

        let entries;
        try { entries = readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (truncated) return;
          if (++scannedCount % 64 === 0) {
            await new Promise(resolveTick => setImmediate(resolveTick));
            checkWorkspaceToolBudget(signal, effectiveDeadline, now);
          }
          if (DEFAULT_SKIP_DIRS.has(entry.name)) continue;
          const childPath = join(dirPath, entry.name);
          if (entry.isSymbolicLink()) {
            try {
              const resolvedChild = resolveSafeWorkspacePath(realRoot, childPath);
              const st = statSync(resolvedChild);
              if (st.isDirectory()) await walk(resolvedChild);
              else if (st.isFile()) scanFile(resolvedChild);
            } catch (err) {
              if (isAbortError(err) || isTimeoutError(err)) throw err;
              // Skip symlinks pointing outside workspace.
            }
            continue;
          }
          if (entry.isDirectory()) await walk(childPath);
          else if (entry.isFile()) scanFile(childPath);
        }
      };

      const baseStat = statSync(basePath);
      if (baseStat.isDirectory()) await walk(basePath);
      else if (baseStat.isFile()) scanFile(basePath);
      checkWorkspaceToolBudget(signal, effectiveDeadline, now);

      return {
        ok: true,
        path: relative(realRoot, basePath).replaceAll('\\', '/') || '.',
        count: matches.length,
        truncated,
        matches
      };
    }

    if (name === 'write_file') {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        return { ok: false, error: 'path is required' };
      }
      if (typeof input.content !== 'string') {
        return { ok: false, error: 'content must be a string' };
      }
      if (Buffer.byteLength(input.content, 'utf8') > MAX_WRITE_BYTES) {
        return { ok: false, error: `content exceeds ${MAX_WRITE_BYTES} byte limit` };
      }
      const targetFile = resolveSafeWorkspacePath(realRoot, input.path);
      if (isBlockedWritePath(realRoot, targetFile)) {
        return { ok: false, code: 'blocked-path', error: 'Writing inside .git is forbidden' };
      }
      let beforeText = '';
      try {
        if (existsSync(targetFile) && statSync(targetFile).isFile()) {
          beforeText = readFileSync(targetFile, 'utf8');
        }
      } catch {}
      const { addedLines, removedLines } = computeLineDiffStats(beforeText, input.content);
      checkWorkspaceToolBudget(signal, effectiveDeadline, now);
      atomicWriteFile(targetFile, input.content, {
        beforeCommit: () => checkWorkspaceToolBudget(signal, effectiveDeadline, now)
      });
      const relPath = relative(realRoot, targetFile).replaceAll('\\', '/');
      recordTouchedFile(touchedFiles, relPath, addedLines, removedLines);
      return {
        ok: true,
        path: relPath,
        bytes: Buffer.byteLength(input.content, 'utf8'),
        addedLines,
        removedLines
      };
    }

    if (name === 'edit_file') {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        return { ok: false, error: 'path is required' };
      }
      if (typeof input.target !== 'string' || !input.target) {
        return { ok: false, error: 'target must be a non-empty string' };
      }
      if (typeof input.replacement !== 'string') {
        return { ok: false, error: 'replacement must be a string' };
      }
      const targetFile = resolveSafeWorkspacePath(realRoot, input.path);
      if (isBlockedWritePath(realRoot, targetFile)) {
        return { ok: false, code: 'blocked-path', error: 'Editing inside .git is forbidden' };
      }
      if (!existsSync(targetFile) || !statSync(targetFile).isFile()) {
        return { ok: false, error: 'Target file does not exist' };
      }
      const existing = readFileSync(targetFile, 'utf8');
      const parts = existing.split(input.target);
      const occurrences = parts.length - 1;
      if (occurrences === 0) {
        return { ok: false, error: 'Target text was not found in file' };
      }
      if (occurrences > 1 && !input.replaceAll) {
        return { ok: false, error: `Target text matched ${occurrences} locations; provide more context or set replaceAll=true` };
      }
      const updated = input.replaceAll
        ? parts.join(input.replacement)
        : existing.replace(input.target, () => input.replacement);
      if (Buffer.byteLength(updated, 'utf8') > MAX_WRITE_BYTES) {
        return { ok: false, error: `Resulting file exceeds ${MAX_WRITE_BYTES} byte limit` };
      }
      const { addedLines, removedLines } = computeLineDiffStats(existing, updated);
      checkWorkspaceToolBudget(signal, effectiveDeadline, now);
      atomicWriteFile(targetFile, updated, {
        beforeCommit: () => checkWorkspaceToolBudget(signal, effectiveDeadline, now)
      });
      const relPath = relative(realRoot, targetFile).replaceAll('\\', '/');
      recordTouchedFile(touchedFiles, relPath, addedLines, removedLines);
      return {
        ok: true,
        path: relPath,
        replacements: input.replaceAll ? occurrences : 1,
        addedLines,
        removedLines
      };
    }

    if (name === 'run_command') {
      return await runSandboxedCommand({
        workspaceRoot: realRoot,
        command: input.command,
        args: input.args,
        cwd: input.cwd || '.',
        timeoutMs: input.timeoutMs,
        deadline: effectiveDeadline,
        now,
        signal
      });
    }

    return { ok: false, error: `Unknown tool: ${name}` };
  } catch (err) {
    if (signal?.aborted) throw getSignalInterruption(signal);
    if (isAbortError(err) || isTimeoutError(err)) throw err;
    return {
      ok: false,
      code: err?.code || 'tool-error',
      error: err?.message || String(err)
    };
  }
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };
  }
  const inputTokens = Number(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens ?? 0) || 0;
  const outputTokens = Number(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens ?? 0) || 0;
  const cachedInputTokens = Number(
    raw.cachedInputTokens
    ?? raw.cached_input_tokens
    ?? raw.cache_read_input_tokens
    ?? 0
  ) || 0;
  const rawTotal = Number(raw.totalTokens ?? raw.total_tokens ?? 0) || 0;
  const totalTokens = rawTotal > 0 ? rawTotal : (inputTokens + outputTokens);
  return { inputTokens, outputTokens, cachedInputTokens, totalTokens };
}

function addUsage(acc, delta) {
  const a = normalizeUsage(acc);
  const d = normalizeUsage(delta);
  const inputTokens = a.inputTokens + d.inputTokens;
  const outputTokens = a.outputTokens + d.outputTokens;
  const cachedInputTokens = a.cachedInputTokens + d.cachedInputTokens;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens: inputTokens + outputTokens
  };
}

export { estimateModelContextWindow };

function requestedWindow(raw, session) {
  const parsed = parseContextWindowInput(raw);
  if (parsed.ok === false) throw makeCodedError(parsed.code, parsed.error);
  if (parsed.mode !== 'inherit') return parsed.tokens;
  return parseContextWindowInput(session?.requestedContextWindow ?? undefined).tokens ?? null;
}

function checkedWindow(options) {
  const effective = resolveEffectiveContextWindow(options);
  if (effective.ok === false) throw makeCodedError(effective.code,
    effective.error || `Requested context window ${effective.requested} exceeds model limit ${effective.hardLimit}`, effective);
  return effective;
}

function endpointIdentity(...fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function directWindowInfo(resolved, model) {
  return { model, catalogMeta: resolved?.modelMeta, endpoint: endpointIdentity(resolved?.protocol, resolved?.baseUrl, resolved?.provider?.id, resolved?.apiKey) };
}

function codexWindowInfo(info, model, home, env) {
  const catalog = Array.isArray(info?.models) ? info.models.find(m => m.model === model) : null;
  return { model, catalogMeta: catalog, codexDefaultContextWindow: info?.defaultContextWindow, runtimeWindowIsBudget: true,
    endpoint: endpointIdentity('codex', info?.path, info?.source, info?.endpointIdentity, home, env?.CODEX_HOME, env?.OPENAI_BASE_URL, env?.OPENAI_API_KEY) };
}

function windowState(info, contextWindow, resumeSession) {
  const requestedContextWindow = requestedWindow(contextWindow, resumeSession);
  const saved = resumeSession?.observedWindow;
  let observedWindow = saved?.model === info.model && saved?.endpoint === info.endpoint ? saved : null;
  let fallback = false;
  const options = () => ({ ...info, requestedContextWindow: fallback ? undefined : requestedContextWindow ?? undefined, runtimeObservedWindow: observedWindow?.maxTokens });
  const effective = () => checkedWindow(options());
  effective();
  return {
    effective,
    snapshot() {
      const resolved = resolveEffectiveContextWindow(options());
      return resolved.ok ? resolved : checkedWindow({ ...options(), requestedContextWindow: undefined });
    },
    fields: () => ({ requestedContextWindow, observedWindow }),
    observe(raw) {
      if (Number.isSafeInteger(raw) && raw > 0) observedWindow = { model: info.model, endpoint: info.endpoint, maxTokens: raw };
    },
    useNative() { fallback = true; }
  };
}

export function computeTelemetrySnapshot({
  lastInputTokens = 0,
  lastCachedTokens = 0,
  maxTokens = 0,
  explicitContextWindow = null,
  effectiveWindow,
  usageSource = lastInputTokens > 0 ? 'measured' : 'unavailable',
  compactionRevision,
  model = '',
  outputTokens = 0,
  generationDurationMs = 0,
  explicitSpeedTps = null
} = {}) {
  const resolvedMax = effectiveWindow?.maxTokens ?? ((typeof explicitContextWindow === 'number' && Number.isFinite(explicitContextWindow) && explicitContextWindow > 0)
    ? Math.floor(explicitContextWindow)
    : ((typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0)
      ? Math.floor(maxTokens)
      : estimateModelContextWindow(model)));

  const usedTokens = Math.max(0, Math.round(Number(lastInputTokens) || 0));
  const rawCached = Math.max(0, Math.round(Number(lastCachedTokens) || 0));
  const cachedTokens = usedTokens > 0 ? Math.min(usedTokens, rawCached) : 0;
  const newInputTokens = Math.max(0, usedTokens - cachedTokens);
  const usedPercent = resolvedMax > 0 && usedTokens > 0
    ? Math.min(100, Math.round((usedTokens / resolvedMax) * 1000) / 10)
    : 0;
  const cacheHitPercent = usedTokens > 0 && cachedTokens > 0
    ? Math.min(100, Math.round((cachedTokens / usedTokens) * 1000) / 10)
    : 0;

  let speedTps = null;
  if (typeof explicitSpeedTps === 'number' && Number.isFinite(explicitSpeedTps) && explicitSpeedTps > 0) {
    speedTps = Math.round(explicitSpeedTps * 10) / 10;
  } else if (generationDurationMs > 0 && outputTokens > 0) {
    speedTps = Math.round((outputTokens / (generationDurationMs / 1000)) * 10) / 10;
  }

  return {
    contextWindow: {
      usedTokens,
      maxTokens: resolvedMax,
      usedPercent,
      cachedTokens,
      newInputTokens,
      cacheHitPercent: usageSource === 'estimated-after-compaction' ? null : cacheHitPercent,
      maxSource: effectiveWindow?.maxSource ?? (explicitContextWindow || maxTokens ? 'runtime' : 'estimate'),
      limitKind: effectiveWindow?.limitKind ?? 'total',
      usageSource,
      ...(compactionRevision ? { compactionRevision } : {})
    },
    speedTps
  };
}

function normalizeContextWindow(raw, model = '') {
  if (!raw || typeof raw !== 'object') {
    return computeTelemetrySnapshot({ model }).contextWindow;
  }
  const explicitMax = (typeof raw.maxTokens === 'number' && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0)
    ? Math.floor(raw.maxTokens)
    : null;
  return computeTelemetrySnapshot({
    lastInputTokens: Number(raw.usedTokens) || 0,
    lastCachedTokens: Number(raw.cachedTokens) || 0,
    effectiveWindow: explicitMax ? { maxTokens: explicitMax, maxSource: raw.maxSource ?? 'legacy', limitKind: raw.limitKind } : undefined,
    usageSource: raw.usageSource,
    compactionRevision: raw.compactionRevision,
    model
  }).contextWindow;
}

function normalizeSpeedTps(raw) {
  return (typeof raw === 'number' && Number.isFinite(raw) && raw > 0)
    ? Math.round(raw * 10) / 10
    : null;
}

function normalizeTouchedFilesList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const map = new Map();
  for (const item of rawList) {
    if (typeof item === 'string') {
      const p = item.trim();
      if (!p) continue;
      if (!map.has(p)) map.set(p, { path: p, added: 0, removed: 0 });
    } else if (item && typeof item === 'object' && typeof item.path === 'string') {
      const p = item.path.trim();
      if (!p) continue;
      const prev = map.get(p) || { path: p, added: 0, removed: 0 };
      map.set(p, {
        path: p,
        added: prev.added + (Number(item.added ?? item.addedLines ?? 0) || 0),
        removed: prev.removed + (Number(item.removed ?? item.removedLines ?? 0) || 0)
      });
    }
  }
  return [...map.values()];
}

function touchedMapToSummary(touchedMap) {
  const touchedFiles = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const entry of touchedMap.values()) {
    const added = Number(entry.added) || 0;
    const removed = Number(entry.removed) || 0;
    touchedFiles.push({ path: entry.path, added, removed });
    totalAdded += added;
    totalRemoved += removed;
  }
  return { touchedFiles, totalAdded, totalRemoved };
}

function normalizeToolCalls(rawResult) {
  const list = Array.isArray(rawResult?.toolCalls)
    ? rawResult.toolCalls
    : (Array.isArray(rawResult?.tool_calls) ? rawResult.tool_calls : []);
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    const name = item.name || item.function?.name || '';
    if (!name) continue;
    const id = String(item.id || item.call_id || `call_${i + 1}`);
    let args = item.arguments ?? item.args ?? item.input ?? item.function?.arguments ?? {};
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { args = {}; }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    const thoughtSignature = item.thoughtSignature || item.thought_signature;
    out.push({
      id,
      name: String(name),
      arguments: args,
      ...(item.syntheticId ? { syntheticId: true } : {}),
      ...(typeof thoughtSignature === 'string' && thoughtSignature ? { thoughtSignature } : {})
    });
  }
  return out;
}

function extractFallbackToolCall(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  const fenced = /```json\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : (trimmed.startsWith('{') && trimmed.endsWith('}') ? trimmed : '');
  if (!candidate) return null;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed?.tool_call?.name) {
      return [{
        id: `call_${randomBytes(4).toString('hex')}`,
        name: String(parsed.tool_call.name),
        arguments: parsed.tool_call.arguments && typeof parsed.tool_call.arguments === 'object'
          ? parsed.tool_call.arguments
          : {}
      }];
    }
    if (Array.isArray(parsed?.tool_calls) && parsed.tool_calls.length) {
      return normalizeToolCalls({ tool_calls: parsed.tool_calls });
    }
  } catch {
    return null;
  }
  return null;
}

function serializeMessagesForTextFallback(messages) {
  const lines = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      lines.push(`[USER]\n${msg.content}`);
    } else if (msg.role === 'assistant') {
      const tc = Array.isArray(msg.toolCalls) && msg.toolCalls.length
        ? `\nTool calls: ${JSON.stringify(msg.toolCalls)}`
        : '';
      lines.push(`[ASSISTANT]\n${msg.content || ''}${tc}`);
    } else if (msg.role === 'tool') {
      lines.push(`[TOOL ${msg.name || msg.toolCallId}]\n${msg.content}`);
    }
  }
  return lines.join('\n\n');
}

function sanitizeToolArgsForLog(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = {};
  for (const [key, val] of Object.entries(args)) {
    if (typeof val === 'string') {
      out[key] = truncateText(val, MAX_TOOL_ARG_PREVIEW_CHARS);
    } else if (Array.isArray(val)) {
      out[key] = val.slice(0, 50).map(item => (typeof item === 'string' ? truncateText(item, 512) : item));
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

function formatToolCallRecord(tc, toolResult, durationMs) {
  const ok = Boolean(toolResult?.ok);
  const path = typeof toolResult?.path === 'string'
    ? toolResult.path
    : (typeof tc.arguments?.path === 'string' ? tc.arguments.path : '');
  const added = Number(toolResult?.addedLines) || 0;
  const removed = Number(toolResult?.removedLines) || 0;

  let summary = '';
  let output = '';
  if (!ok) {
    summary = truncateText(toolResult?.error || 'Tool call failed', 200);
    output = truncateText(toolResult?.output || toolResult?.error || '', MAX_TOOL_OUTPUT_PREVIEW_CHARS);
  } else if (tc.name === 'list_dir') {
    const entries = Array.isArray(toolResult.entries) ? toolResult.entries : [];
    summary = `${entries.length} entries in ${path || '.'}`;
    output = truncateText(
      entries.map(e => (e.type === 'dir' ? `${e.name}/` : e.name)).join('\n'),
      MAX_TOOL_OUTPUT_PREVIEW_CHARS
    );
  } else if (tc.name === 'glob_files') {
    const files = Array.isArray(toolResult.files) ? toolResult.files : [];
    summary = `${files.length} files matching ${toolResult.pattern || tc.arguments?.pattern || ''}`;
    output = truncateText(files.join('\n'), MAX_TOOL_OUTPUT_PREVIEW_CHARS);
  } else if (tc.name === 'search_files') {
    const matches = Array.isArray(toolResult.matches) ? toolResult.matches : [];
    summary = `${matches.length} matches for ${truncateText(tc.arguments?.query || '', 80)}`;
    output = truncateText(matches.join('\n'), MAX_TOOL_OUTPUT_PREVIEW_CHARS);
  } else if (tc.name === 'read_file') {
    const range = toolResult.totalLines > 0
      ? `L${toolResult.startLine}-${toolResult.endLine}/${toolResult.totalLines}`
      : 'empty';
    summary = `${path} (${range})`;
    output = truncateText(toolResult.content || '', MAX_TOOL_OUTPUT_PREVIEW_CHARS);
  } else if (tc.name === 'edit_file' || tc.name === 'write_file') {
    summary = `${path} (+${added} -${removed})`;
    output = summary;
  } else if (tc.name === 'run_command') {
    summary = `exit ${toolResult.exitCode ?? 0} (${toolResult.durationMs ?? durationMs}ms)`;
    output = truncateText(toolResult.output || '', MAX_TOOL_OUTPUT_PREVIEW_CHARS);
  } else {
    summary = tc.name;
    output = truncateText(JSON.stringify(toolResult), MAX_TOOL_OUTPUT_PREVIEW_CHARS);
  }

  return {
    id: tc.id,
    name: tc.name,
    args: sanitizeToolArgsForLog(tc.arguments),
    status: ok ? 'completed' : 'failed',
    ok,
    summary,
    output,
    path,
    added,
    removed,
    durationMs: Math.max(0, Number(durationMs) || 0)
  };
}

function normalizeServerToolCallRecords(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  const out = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : 'web_search';
    const id = String(item.id || `server_tool_${i + 1}`);
    const rawArgs = (item.args && typeof item.args === 'object' && !Array.isArray(item.args))
      ? item.args
      : ((item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments))
        ? item.arguments
        : {});
    const args = sanitizeToolArgsForLog(rawArgs);
    const ok = item.ok !== false;
    const fallbackSummary = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : name;
    const summary = truncateText(
      typeof item.summary === 'string' && item.summary.trim() ? item.summary.trim() : fallbackSummary,
      200
    );
    const output = truncateText(
      typeof item.output === 'string' ? item.output : '',
      MAX_TOOL_OUTPUT_PREVIEW_CHARS
    );
    out.push({
      id,
      name,
      args,
      ok,
      summary,
      output,
      path: '',
      added: 0,
      removed: 0,
      durationMs: Math.max(0, Number(item.durationMs) || 0)
    });
  }
  return out;
}

function isRateLimitOrOverloadError(err, status) {
  const code = Number(status || err?.status || 0);
  if (code === 429 || code === 503) return true;
  const msg = String(err?.message || err || '');
  return /\b(?:429|503)\b|rate[\s-]?limit|too many requests|service unavailable|overloaded/i.test(msg);
}

const RETRYABLE_PROVIDER_CODES = new Set([
  'server_error', 'overloaded_error', 'rate_limit_exceeded', 'internal_error', 'service_unavailable'
]);
const TRANSIENT_TRANSPORT_RE = /\b(?:ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_[A-Z0-9_]+|fetch failed|socket hang up|premature close|network error|timed out)\b/i;

function isRetryableTurnError(err, { remainingMs = Infinity, deadlineExpired = false } = {}) {
  if (!err || isAbortError(err) || deadlineExpired || remainingMs <= 0) return false;
  if (isTimeoutError(err)) return remainingMs > 15_000;
  const status = Number(err.status) || 0;
  if (status >= 400) return RETRYABLE_HTTP_STATUSES.has(status);
  if (err.code === 'stream-truncated' || err.code === 'stream-incomplete') return true;
  if (RETRYABLE_PROVIDER_CODES.has(String(err.providerCode || '').toLowerCase())) return true;
  return TRANSIENT_TRANSPORT_RE.test(err.code || '')
    || TRANSIENT_TRANSPORT_RE.test(err.transportCode || '')
    || TRANSIENT_TRANSPORT_RE.test(err.cause?.code || '')
    || ((err.code === 'request-failed' || !err.code)
      && TRANSIENT_TRANSPORT_RE.test(String(err.error || err.message || '')));
}

const INTERRUPTED_TOOL_ERROR = 'Tool execution interrupted before completion';

function repairDanglingToolCalls(messages, currentUser) {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role === 'tool') {
      // Results consumed by a paired assistant group are skipped over below.
      messages.splice(i--, 1);
      continue;
    }
    if (msg?.role !== 'assistant') continue;
    const calls = getMessageToolCallList(msg);
    if (!calls.length) continue;
    if (i === messages.length - 1 || (currentUser && messages[i + 1] === currentUser)) {
      messages.splice(i, 1);
      i--;
      continue;
    }
    const results = new Map();
    let end = i + 1;
    while (messages[end]?.role === 'tool') end++;
    // 倒序入栈后按调用出现的顺序消费，同一个 ID 的每条结果只能匹配一次。
    for (let j = end - 1; j > i; j--) {
      const result = messages[j];
      const id = result.toolCallId ?? result.tool_call_id;
      const stack = results.get(id);
      if (stack) stack.push(result);
      else results.set(id, [result]);
    }
    const ordered = calls.map(tc => results.get(tc.id)?.pop() ?? {
      role: 'tool',
      toolCallId: tc.id,
      name: tc.name || tc.function?.name,
      content: JSON.stringify({ ok: false, error: INTERRUPTED_TOOL_ERROR })
    });
    messages.splice(i + 1, end - i - 1, ...ordered);
    i += ordered.length;
  }
}

function abortableDelay(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(getSignalInterruption(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(getSignalInterruption(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function sessionsDirPath(dataDir) {
  return join(dataDir, 'external-workers', 'sessions');
}

function sessionFilePath(dataDir, sessionId) {
  return join(sessionsDirPath(dataDir), `${sessionId}.json`);
}

function workerStatusDirPath(dataDir) {
  return join(dataDir, 'external-workers', 'status');
}

function sessionStatusPath(dataDir, sessionId) {
  return join(workerStatusDirPath(dataDir), sessionId);
}

function readWorkerStatusRecord(dataDir, sessionId, runId = 'latest') {
  if (!isValidSessionId(sessionId) || !isValidWorkerId(runId)) return null;
  try {
    const record = JSON.parse(readFileSync(join(sessionStatusPath(dataDir, sessionId), `${runId}.json`), 'utf8'));
    if (record?.sessionId === sessionId && (runId === 'latest' || record.runId === runId)) return record;
  } catch {}
  return null;
}

function removeWorkerStatusRecords(dataDir, sessionId) {
  if (!isValidSessionId(sessionId)) return false;
  const path = sessionStatusPath(dataDir, sessionId);
  if (!existsSync(path)) return false;
  try {
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function liveStatusFilePath(dataDir) {
  return join(dataDir, 'external-workers', 'live-status.json');
}

function readStatusLockPid(text) {
  // 兼容仅写入 PID 的旧锁。
  const pid = Number(/^(\d+)(?::[a-f0-9]{32})?$/.exec(text.trim())?.[1]);
  return pid > 0 && pid <= 0x7fff_ffff ? pid : 0;
}

function removeStatusReapTicket(ticket) {
  try { unlinkSync(join(ticket, 'lock')); } catch {}
  try {
    rmdirSync(ticket);
    return true;
  } catch (err) { return err?.code === 'ENOENT'; }
}

function hasStatusLockReaper(lockFile, ownTicket) {
  const dir = dirname(lockFile);
  const lockName = basename(lockFile);
  const prefix = `${lockName}.reaping.`;
  let active = false;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === `${lockName}.reap` && entry.isFile()) {
      // 旧版标记不参与仲裁，即使清理失败也不会阻塞。
      const legacy = join(dir, entry.name);
      try {
        const pid = readStatusLockPid(readFileSync(legacy, 'utf8'));
        if (!pid || !isPidAlive(pid)) unlinkSync(legacy);
      } catch {}
    } else if (entry.name !== ownTicket && entry.name.startsWith(prefix)) {
      const pid = Number(/^(\d+)\.[a-f0-9]{32}$/.exec(entry.name.slice(prefix.length))?.[1]);
      const ticket = join(dir, entry.name);
      if (entry.isDirectory()) {
        const stat = lstatSync(ticket, { throwIfNoEntry: false });
        if (!stat?.isDirectory()) continue;
        // 回收凭据只保护短临界区，过期后即使 PID 仍存活也应清理。
        if (Date.now() - stat.mtimeMs >= STATUS_LOCK_REAP_TTL_MS) {
          // 必须先移除旧目录，确保暂停的回收者恢复后无法再向其中移动主锁。
          if (!removeStatusReapTicket(ticket)) active = true;
        } else if (isPidAlive(pid)) active = true;
        else removeStatusReapTicket(ticket);
      } else if (entry.isFile()) {
        try { unlinkSync(ticket); } catch {}
      }
    }
  }
  return active;
}

function readStatusLock(lockFile) {
  const stat = lstatSync(lockFile, { bigint: true });
  return stat.isFile() ? { stat, text: readFileSync(lockFile, 'utf8') } : null;
}

function canReapStatusLock(lock) {
  if (!lock) return false;
  const pid = readStatusLockPid(lock.text);
  return pid ? !isPidAlive(pid) : Date.now() - Number(lock.stat.mtimeMs) >= STATUS_LOCK_WRITE_GRACE_MS;
}

function reclaimDeadStatusLock(lockFile) {
  try {
    if (!canReapStatusLock(readStatusLock(lockFile))) return false;
    // 先公布独立凭据，再检查是否有其他回收者。只有独占检查的回收者能移动主锁。
    const ticket = `${lockFile}.reaping.${process.pid}.${randomBytes(16).toString('hex')}`;
    mkdirSync(ticket, { mode: 0o700 });
    try {
      if (hasStatusLockReaper(lockFile, basename(ticket))) return false;
      const candidate = readStatusLock(lockFile);
      if (!canReapStatusLock(candidate)) return false;
      // 探测 PID 时原持锁者可能刚好释放并退出，必须再次确认主锁仍是同一个文件。
      const current = readStatusLock(lockFile);
      if (!current || current.text !== candidate.text) return false;
      const { dev, ino, mtimeNs, ctimeNs, size } = current.stat;
      if (dev !== candidate.stat.dev || ino !== candidate.stat.ino || mtimeNs !== candidate.stat.mtimeNs ||
          ctimeNs !== candidate.stat.ctimeNs || size !== candidate.stat.size) return false;
      renameSync(lockFile, join(ticket, 'lock'));
      return true;
    } finally {
      removeStatusReapTicket(ticket);
    }
  } catch { return false; }
}

function ownsStatusLock(lockFile, payload) {
  try { return readFileSync(lockFile, 'utf8') === payload; } catch { return false; }
}

function waitForStatusLock(deadline) {
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) return false;
  const backoffMs = LIVE_STATUS_LOCK_BACKOFF_MS * (0.5 + Math.random());
  Atomics.wait(SYNC_WAIT_BUFFER, 0, 0, Math.min(backoffMs, remainingMs));
  return performance.now() < deadline;
}

function createFallbackStatusLock(lockFile, payload, deadline) {
  const fd = openSync(lockFile, 'wx', 0o600);
  let owned = false;
  try {
    writeFileSync(fd, payload);
    // 写入前已有的回收者可能仍在处理空锁。必须先等其退出，再核对路径上的凭据。
    do {
      if (!hasStatusLockReaper(lockFile)) {
        owned = ownsStatusLock(lockFile, payload);
        break;
      }
      if (!ownsStatusLock(lockFile, payload)) break;
    } while (waitForStatusLock(deadline));
    return owned ? payload : null;
  } finally {
    // 未获准进入时只废弃自己的文件句柄，不碰可能已属于继任者的路径。
    if (!owned) {
      try { ftruncateSync(fd, 0); } catch {}
    }
    try { closeSync(fd); } catch {}
  }
}

function createStatusLock(lockFile, deadline) {
  const token = randomBytes(16).toString('hex');
  const payload = `${process.pid}:${token}`;
  const temp = `${lockFile}.${process.pid}.${token}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, payload); } finally { closeSync(fd); }
    // 硬链接只发布已写完整的载荷，并且不会覆盖现有锁。
    try {
      linkSync(temp, lockFile);
      return payload;
    } catch (err) {
      if (err?.code === 'EEXIST') throw err;
      // exFAT 等文件系统可能返回 EISDIR。除非父目录已丢失，否则都尝试独占创建。
      let missingParent = false;
      try { missingParent = !statSync(dirname(lockFile)).isDirectory(); }
      catch (statErr) { missingParent = statErr?.code === 'ENOENT' || statErr?.code === 'ENOTDIR'; }
      if (missingParent) throw err;
    }
  } finally {
    try { unlinkSync(temp); } catch {}
  }
  return createFallbackStatusLock(lockFile, payload, deadline);
}

// 串行执行跨进程状态发布和删除，不根据文件年龄抢占活锁。
function withStatusLock(lockFile, fn, { timeoutMs = LIVE_STATUS_LOCK_TIMEOUT_MS } = {}) {
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  try { hasStatusLockReaper(lockFile); } catch {}
  let cause;
  const deadline = performance.now() + timeoutMs;
  do {
    let payload;
    try {
      payload = createStatusLock(lockFile, deadline);
    } catch (err) {
      cause = err;
      if (err?.code !== 'EEXIST') break;
      if (reclaimDeadStatusLock(lockFile)) continue;
    }
    if (payload && ownsStatusLock(lockFile, payload)) {
      try {
        return fn();
      } finally {
        // 已获准的活锁不会再被回收，且只能由持有此凭据的创建者释放。
        try { if (ownsStatusLock(lockFile, payload)) unlinkSync(lockFile); } catch {}
      }
    }
    if (!waitForStatusLock(deadline)) break;
  } while (performance.now() < deadline);
  throw makeCodedError('LOCK_TIMEOUT', 'Could not acquire ' + basename(lockFile), { cause });
}

function withLiveStatusLock(dataDir, fn, opts) {
  return withStatusLock(join(dataDir, 'external-workers', 'live-status.lock'), fn, opts);
}

function withRunStatusLock(dataDir, fn) {
  return withStatusLock(join(dataDir, 'external-workers', 'run-status.lock'), fn);
}

function abortMarkerPath(dataDir, sessionId) {
  return join(dataDir, 'external-workers', 'abort', `${sessionId}.abort`);
}

function readLiveStatusSnapshot(dataDir, { bestEffort = false, requireSnapshotForRecords = false } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(liveStatusFilePath(dataDir), 'utf8'));
    if (!Array.isArray(parsed?.active) || !Array.isArray(parsed?.recent)
        || [...parsed.active, ...parsed.recent].some(entry => !isValidSessionId(entry?.sessionId) || entry.sessionId !== entry.sessionId.trim())) {
      throw new Error('Invalid live-status snapshot');
    }
    return {
      version: 2,
      updatedAt: Number(parsed?.updatedAt) || 0,
      active: Array.isArray(parsed?.active) ? parsed.active : [],
      recent: Array.isArray(parsed?.recent) ? parsed.recent : []
    };
  } catch (err) {
    // 写入和占位不能将读取失败误判为空闲快照。
    if (!bestEffort && err?.code !== 'ENOENT') throw err;
    if (requireSnapshotForRecords) {
      const hasEntries = (dir, predicate) => {
        try { return readdirSync(dir, { withFileTypes: true }).some(predicate); }
        catch (readErr) { if (readErr?.code === 'ENOENT') return false; throw readErr; }
      };
      if (hasEntries(sessionsDirPath(dataDir), entry => entry.name.endsWith('.json'))
          || hasEntries(workerStatusDirPath(dataDir), () => true)) throw err;
    }
    return { version: 2, updatedAt: 0, active: [], recent: [] };
  }
}

function writeLiveStatusSnapshot(dataDir, snapshot, beforeCommit) {
  atomicWriteJson(liveStatusFilePath(dataDir), {
    version: 2,
    updatedAt: Date.now(),
    active: snapshot.active,
    recent: snapshot.recent.slice(0, MAX_RECENT_WORKERS)
  }, { mode: 0o600, dirMode: 0o700, beforeCommit });
}

function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return 'unknown';
  if (pid === process.pid) return 'alive';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    if (err?.code === 'ESRCH') return 'dead';
    return err?.code === 'EPERM' ? 'inaccessible' : 'unknown';
  }
}

function isPidAlive(pid) {
  return probePid(pid) !== 'dead';
}

function readSessionRecord(dataDir, sessionId) {
  if (!isValidSessionId(sessionId)) return null;
  const fp = sessionFilePath(dataDir, sessionId);
  if (!existsSync(fp)) return null;
  try {
    const parsed = JSON.parse(readFileSync(fp, 'utf8'));
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch {
    return null;
  }
}

function currentSessionRunId(session) {
  const latestTurn = Array.isArray(session?.turns) ? session.turns.at(-1) : null;
  return session?.runId || latestTurn?.runId;
}

function writeSessionRecord(dataDir, sessionId, record) {
  atomicWriteJson(sessionFilePath(dataDir, sessionId), record, { mode: 0o600, dirMode: 0o700 });
}

function resolveProviderModel(store, ref) {
  if (typeof store?.resolveModelAsync === 'function') {
    return store.resolveModelAsync(ref);
  }
  return store.resolveModel(ref);
}

function buildNormalizedSessionDetail(raw) {
  const touchedFiles = normalizeTouchedFilesList(raw.touchedFiles);
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const tf of touchedFiles) {
    totalAdded += tf.added;
    totalRemoved += tf.removed;
  }
  const { messages: _ignoredMessages, ...rest } = raw;
  const model = raw.model || raw.resolvedModel || '';
  const backend = raw.backend === 'codex' || String(raw.target || '').startsWith('codex::') ? 'codex' : 'api';
  return {
    version: 2,
    backend,
    sessionId: raw.sessionId || '',
    role: raw.role || 'External Worker',
    target: raw.target || '',
    providerName: raw.providerName || (backend === 'codex' ? 'OpenAI Codex' : ''),
    model,
    ...(raw.codexSource ? { codexSource: raw.codexSource } : {}),
    ...(raw.codexThreadId ? { codexThreadId: raw.codexThreadId } : {}),
    ...(raw.reasoningEffort ? { reasoningEffort: raw.reasoningEffort } : {}),
    ...(raw.resumeCommand ? { resumeCommand: raw.resumeCommand } : {}),
    cwd: raw.cwd || '',
    permission: raw.permission || raw.effectivePermission || 'read-only',
    status: raw.status || 'completed',
    phase: raw.phase || raw.status || 'completed',
    step: Number(raw.step) || 0,
    maxSteps: normalizeMaxSteps(raw.maxSteps),
    startedAt: Number(raw.startedAt) || Number(raw.updatedAt) || 0,
    updatedAt: Number(raw.updatedAt) || 0,
    finishedAt: raw.finishedAt ?? null,
    durationMs: Number(raw.durationMs) || 0,
    usage: normalizeUsage(raw.usage),
    contextWindow: normalizeContextWindow(raw.contextWindow, model),
    requestedContextWindow: raw.requestedContextWindow ?? null,
    observedWindow: raw.observedWindow ?? null,
    ...(raw.compactionUsage ? { compactionUsage: raw.compactionUsage, compactions: raw.compactions || [] } : {}),
    ...(raw.warnings?.length ? { warnings: raw.warnings } : {}),
    speedTps: normalizeSpeedTps(raw.speedTps),
    touchedFiles,
    totalAdded: Number.isFinite(raw.totalAdded) ? raw.totalAdded : totalAdded,
    totalRemoved: Number.isFinite(raw.totalRemoved) ? raw.totalRemoved : totalRemoved,
    turns: Array.isArray(raw.turns) ? raw.turns.map(turn => ({ ...turn, contextWindow: normalizeContextWindow(turn.contextWindow, model) })) : [],
    ...(raw.runId ? { runId: raw.runId } : {}),
    ...(typeof raw.cwdConfirmed === 'boolean' ? { cwdConfirmed: raw.cwdConfirmed } : {}),
    ...(typeof raw.truncatedByMaxSteps === 'boolean' ? { truncatedByMaxSteps: raw.truncatedByMaxSteps } : {}),
    ...(raw.errorCode ? { errorCode: raw.errorCode } : {}),
    ...('error' in rest ? { error: rest.error } : {})
  };
}

export function runDirectWorker(options = {}) {
  return runWithWorkerBudget(runDirectTurn, options, 'Direct worker');
}

async function runDirectTurn({
  target,
  prompt,
  role = 'External Worker',
  cwd = process.cwd(),
  cwdConfirmed,
  permission = 'read-only',
  maxSteps = DEFAULT_MAX_STEPS,
  enableProviderWebSearch = true,
  contextWindow,
  maxTokens,
  resolvedProvider,
  summarizeFn,
  sessionId = '',
  runId = generateSessionId('run'),
  resumeSession = null,
  dataDir = defaultDataDir(),
  providerStore,
  completeAgentTurnFn,
  completeTextFn,
  fetcher,
  home,
  env,
  now = Date.now,
  onProgress,
  onSessionUpdate
}, { startedAt: turnStartedAt, deadline, signal, getRemainingMs }) {
  const store = providerStore || createAiProvidersStore(dataDir);
  const resolved = resolvedProvider ?? await awaitWorkerSetup(() => resolveProviderModel(store, target), signal);
  getRemainingMs();
  if (!resolved?.ok) {
    throw makeCodedError(resolved?.code || 'provider-error', resolved?.error || `Failed to resolve model: ${target}`);
  }

  const effectivePermission = resolveEffectivePermission(permission, permission);
  const parsedRef = parseExternalTarget(target);
  const resolvedModel = typeof resolved.model === 'string' && resolved.model.trim()
    ? resolved.model.trim()
    : (parsedRef.model || '');
  const providerName = typeof resolved.provider?.name === 'string' && resolved.provider.name.trim()
    ? resolved.provider.name.trim()
    : (parsedRef.providerId || '');

  const tools = getWorkspaceToolDefinitions(effectivePermission);
  const stepLimit = normalizeMaxSteps(maxSteps);
  const resolvedCwd = isAbsolute(cwd) ? cwd : resolve(cwd);
  const realRoot = resolveSafeWorkspacePath(resolvedCwd, '.');
  const activeSessionId = resumeSession?.sessionId
    || ((sessionId && isValidSessionId(sessionId)) ? sessionId : generateSessionId('ext'));

  const sessionTouchedMap = new Map();
  for (const tf of normalizeTouchedFilesList(resumeSession?.touchedFiles)) {
    sessionTouchedMap.set(tf.path, { ...tf });
  }
  const turnTouchedMap = new Map();

  const messages = Array.isArray(resumeSession?.messages) ? structuredClone(resumeSession.messages) : [];
  const currentUserMessage = { role: 'user', content: String(prompt ?? '') };
  messages.push(currentUserMessage);

  const priorTurns = Array.isArray(resumeSession?.turns) ? structuredClone(resumeSession.turns) : [];
  const priorDurationMs = priorTurns.reduce((sum, t) => sum + (Number(t?.durationMs) || 0), 0);
  const sessionStartedAt = Number(resumeSession?.startedAt) || turnStartedAt;
  let sessionUsage = normalizeUsage(resumeSession?.usage);
  let turnUsage = normalizeUsage(null);

  let lastContextTokens = Number(resumeSession?.contextWindow?.usedTokens) || 0;
  let lastCachedTokens = Number(resumeSession?.contextWindow?.cachedTokens) || 0;
  const context = windowState(directWindowInfo(resolved, resolvedModel), contextWindow, resumeSession);
  let usageSource = resumeSession?.contextWindow?.usageSource;
  const compactions = Array.isArray(resumeSession?.compactions) ? structuredClone(resumeSession.compactions) : [];
  let compactionUsage = normalizeUsage(resumeSession?.compactionUsage);
  let turnCompactionUsage = normalizeUsage(null);
  let modelGenDurationMs = 0;
  let turnOutputTokens = 0;
  const priorSpeedTps = normalizeSpeedTps(resumeSession?.speedTps);

  const currentTelemetry = () => computeTelemetrySnapshot({
    lastInputTokens: lastContextTokens,
    lastCachedTokens,
    effectiveWindow: context.snapshot(),
    usageSource,
    compactionRevision: compactions.at(-1)?.revision,
    model: resolvedModel,
    outputTokens: turnOutputTokens,
    generationDurationMs: modelGenDurationMs,
    explicitSpeedTps: (turnOutputTokens > 0 && modelGenDurationMs > 0) ? null : priorSpeedTps
  });

  const initialTelemetry = currentTelemetry();
  const currentTurn = {
    id: generateSessionId('turn'),
    runId,
    maxSteps: stepLimit,
    prompt: String(prompt ?? ''),
    startedAt: turnStartedAt,
    finishedAt: null,
    durationMs: 0,
    status: 'running',
    error: '',
    steps: [],
    finalText: '',
    touchedFiles: [],
    usage: turnUsage,
    contextWindow: initialTelemetry.contextWindow,
    speedTps: initialTelemetry.speedTps
  };
  const turns = [...priorTurns, currentTurn];

  const agentTurnImpl = typeof completeAgentTurnFn === 'function'
    ? completeAgentTurnFn
    : (typeof aiProvider.completeAgentTurn === 'function' ? aiProvider.completeAgentTurn : null);
  const textImpl = typeof completeTextFn === 'function'
    ? completeTextFn
    : aiProvider.completeText;

  const toolListSummary = tools.map(t => t.name).join(', ');
  const useProviderWebSearch = enableProviderWebSearch !== false;
  const systemPrompt = [
    `You are acting as an external subagent (${role}) working inside workspace: ${realRoot}.`,
    `Effective permission tier: ${effectivePermission}. Available workspace tools: ${toolListSummary}.`,
    'If your model provider exposes a built-in web search tool alongside these local workspace tools, you may use it for up-to-date external information; if web search is unavailable or unsupported, state that clearly rather than fabricating search results.',
    'Never attempt to access paths outside the workspace root.',
    'Prefer targeted file reads (startLine/endLine) and search/glob before editing.',
    'When finished, respond clearly and concisely with findings, changes made, and verification notes.'
  ].join('\n');

  let finalText = '';
  let stepsExecuted = 0;
  let truncatedByMaxSteps = false;

  const emit = evt => {
    if (typeof onProgress === 'function') {
      try { onProgress(evt); } catch {}
    }
  };

  const persistSession = (status, phase, errorMsg = '', errorCode = '') => {
    const ts = now();
    const turnDur = Math.max(0, ts - turnStartedAt);
    const isTerminal = status !== 'running';
    const telemetry = currentTelemetry();
    currentTurn.status = status;
    currentTurn.error = errorMsg;
    currentTurn.errorCode = errorCode;
    currentTurn.truncatedByMaxSteps = truncatedByMaxSteps;
    currentTurn.durationMs = turnDur;
    currentTurn.finishedAt = isTerminal ? ts : null;
    currentTurn.usage = turnUsage;
    currentTurn.compactionUsage = turnCompactionUsage;
    Object.assign(currentTurn, context.fields());
    currentTurn.contextWindow = telemetry.contextWindow;
    currentTurn.speedTps = telemetry.speedTps;
    currentTurn.touchedFiles = touchedMapToSummary(turnTouchedMap).touchedFiles;

    const sessionTouch = touchedMapToSummary(sessionTouchedMap);
    const sessionRecord = {
      version: 2,
      backend: 'api',
      sessionId: activeSessionId,
      runId,
      error: errorMsg,
      errorCode,
      truncatedByMaxSteps,
      role,
      target,
      providerName,
      model: resolvedModel,
      cwd: realRoot,
      cwdConfirmed: cwdConfirmed === undefined ? resumeSession?.cwdConfirmed === true : Boolean(cwdConfirmed),
      permission: effectivePermission,
      status,
      phase,
      step: stepsExecuted,
      maxSteps: stepLimit,
      startedAt: sessionStartedAt,
      updatedAt: ts,
      finishedAt: isTerminal ? ts : null,
      durationMs: priorDurationMs + turnDur,
      usage: sessionUsage,
      ...context.fields(),
      contextWindow: telemetry.contextWindow,
      speedTps: telemetry.speedTps,
      touchedFiles: sessionTouch.touchedFiles,
      totalAdded: sessionTouch.totalAdded,
      totalRemoved: sessionTouch.totalRemoved,
      turns,
      workingContext: projection.workingContext,
      compactions,
      compactionUsage,
      messages
    };
    writeSessionRecord(dataDir, activeSessionId, sessionRecord);
    if (typeof onSessionUpdate === 'function') {
      try { onSessionUpdate(sessionRecord); } catch {}
    }
    return sessionRecord;
  };

  const fallbackSys = [systemPrompt,
    'To call a workspace tool, respond ONLY with a JSON block: {"tool_call":{"name":"<tool>","arguments":{...}}}.',
    `Tool schemas: ${JSON.stringify(tools)}`
  ].join('\n');
  const projection = createContextProjection({
    messages, resumeSession, repair: view => repairDanglingToolCalls(view, currentUserMessage),
    estimate: view => estimateContextTokens(agentTurnImpl && aiProvider.AI_PROTOCOLS.includes(resolved.protocol) && resolved.baseUrl
      ? aiProvider.buildAgentTurnRequest({ endpoint: resolved, model: resolvedModel, systemPrompt, tools,
          messages: view, enableProviderWebSearch: useProviderWebSearch, stream: true }).init.body
      : { system: fallbackSys, prompt: serializeMessagesForTextFallback(view) }),
    getWindow: context.effective,
    outputTokenLimit: resolved.modelMeta?.outputTokenLimit,
    requestedOutputTokens: maxTokens,
    runId, now,
    async summarize({ system, prompt: source, maxTokens }) {
      const request = { system, systemPrompt: system, prompt: source, messages: [{ role: 'user', content: source }],
        provider: resolved.protocol, protocol: resolved.protocol, baseUrl: resolved.baseUrl, model: resolvedModel,
        apiKey: resolved.apiKey || '', signal, deadline, timeoutMs: turnTimeoutMs(getRemainingMs()),
        fetcher, home, env, tools: [], enableProviderWebSearch: false, stream: false, maxTokens };
      const summarizeImpl = summarizeFn || agentTurnImpl || textImpl;
      if (resolved.protocol === 'openai') request.chatOutputTokenField = 'max_completion_tokens';
      let result;
      try { result = await awaitWorkerSetup(() => summarizeImpl(request), signal); }
      catch (err) {
        getRemainingMs();
        throw makeCodedError('CONTEXT_COMPACTION_FAILED', err?.message || 'Context summarization failed');
      }
      getRemainingMs();
      const summary = typeof result === 'string' ? result : result?.text;
      if (result?.ok === false || !summary?.trim()) throw makeCodedError('CONTEXT_COMPACTION_FAILED', result?.error || 'Context summarization returned no text');
      turnCompactionUsage = addUsage(turnCompactionUsage, result?.usage);
      compactionUsage = addUsage(compactionUsage, result?.usage);
      return summary.trim();
    },
    onStart(step) {
      persistSession('running', 'compacting');
      emit({ phase: 'compacting', step, maxSteps: stepLimit, detail: 'Compacting context' });
    },
    onCommit(_working, record) {
      compactions.push(record);
      lastContextTokens = record.afterEstimate;
      lastCachedTokens = 0;
      usageSource = 'estimated-after-compaction';
      persistSession('running', 'compacting');
      persistSession('running', 'thinking');
      emit({ phase: 'thinking', step: record.step, maxSteps: stepLimit, detail: 'Context compacted' });
    }
  });

  const runStep = async step => {
    getRemainingMs();
    stepsExecuted = step;
    const stepStartedAt = now();
    const stepRecord = {
      index: step,
      startedAt: stepStartedAt,
      thinkingDurationMs: 0,
      thinking: '',
      text: '',
      toolCalls: []
    };
    let stepPushed = false;
    const ensureStepPushed = () => {
      if (!stepPushed) {
        stepPushed = true;
        currentTurn.steps.push(stepRecord);
      }
    };
    persistSession('running', 'thinking');
    const stepLabel = stepLimit > 0 ? `Step ${step}/${stepLimit}` : `Step ${step}`;
    emit({ phase: 'thinking', step, maxSteps: stepLimit, detail: `${stepLabel}: waiting for model` });

    let turnText = '';
    let turnThinking = '';
    let toolCalls = [];
    let serverToolCalls = [];
    let stepOutputTokens = 0;
    let lastStreamPersistAt = stepStartedAt;
    let firstThinkingAt = 0;
    let lastThinkingAt = 0;
    let trailingPersistTimer;

    const clearStreamPersistTimer = () => {
      clearTimeout(trailingPersistTimer);
      trailingPersistTimer = undefined;
    };
    const flushStreamSnapshot = () => {
      clearStreamPersistTimer();
      if (signal.aborted) return;
      lastStreamPersistAt = now();
      if (firstThinkingAt > 0 && lastThinkingAt >= firstThinkingAt) {
        stepRecord.thinkingDurationMs = Math.max(1000, lastThinkingAt - firstThinkingAt);
      }
      // 非终态流式尾帧尽力写盘，防止定时器回调内磁盘错误演变为未捕获异常
      try {
        persistSession('running', 'thinking');
      } catch {}
    };
    const persistStreamSnapshot = () => {
      ensureStepPushed();
      const delayMs = STREAM_PERSIST_INTERVAL_MS - (now() - lastStreamPersistAt);
      if (delayMs <= 0) flushStreamSnapshot();
      else trailingPersistTimer ??= setTimeout(flushStreamSnapshot, delayMs);
    };

    try {
      let requestView = await projection.prepare(step);
      let overflowRetried = false;
      const maxAttempts = MAX_LLM_TURN_RETRIES + 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const remainingMs = getRemainingMs();
        const commonRequest = {
          provider: resolved.protocol,
          protocol: resolved.protocol,
          baseUrl: resolved.baseUrl,
          model: resolvedModel,
          apiKey: resolved.apiKey || '',
          fetcher,
          home,
          env,
          signal,
          timeoutMs: turnTimeoutMs(remainingMs),
          firstByteTimeoutMs: Math.min(remainingMs, DEFAULT_FIRST_BYTE_TIMEOUT_MS),
          idleTimeoutMs: Math.min(remainingMs, DEFAULT_TURN_IDLE_TIMEOUT_MS),
          stream: true,
          ...(resolved.protocol === 'anthropic' ? { maxTokens: requestView.outputReserve }
            : (maxTokens === undefined ? {} : { maxTokens }))
        };

        const llmStartedAt = now();
        let attemptStreaming = true;

        try {
          if (agentTurnImpl) {
            const turnResult = await agentTurnImpl({
              ...commonRequest,
              system: systemPrompt,
              systemPrompt,
              messages: requestView.messages,
              tools,
              enableProviderWebSearch: useProviderWebSearch,
              onThinkingDelta: (_chunk, fullThinking) => {
                if (!attemptStreaming || signal.aborted) return;
                const ts = now();
                if (!firstThinkingAt) firstThinkingAt = ts;
                lastThinkingAt = ts;
                stepRecord.thinking = truncateText(String(fullThinking || '').trim(), MAX_THINKING_CHARS);
                persistStreamSnapshot();
              },
              onDelta: (_chunk, fullText) => {
                if (!attemptStreaming || signal.aborted) return;
                stepRecord.text = truncateText(String(fullText || ''), MAX_STEP_TEXT_CHARS);
                persistStreamSnapshot();
              }
            });
            getRemainingMs();
            const llmDurationMs = Math.max(0, now() - llmStartedAt);
            if (turnResult?.ok === false) {
              throw makeCodedError(turnResult.code || 'provider-error', turnResult.error || 'Agent turn failed', {
                name: turnResult.name || 'Error',
                status: turnResult.status,
                providerCode: turnResult.providerCode,
                providerParam: turnResult.providerParam,
                transportCode: turnResult.transportCode,
                retryAfterMs: turnResult.retryAfterMs,
                cause: turnResult.cause
              });
            }
            turnText = typeof turnResult?.text === 'string'
              ? turnResult.text
              : (typeof turnResult?.content === 'string' ? turnResult.content : '');
            turnThinking = typeof turnResult?.thinking === 'string' ? turnResult.thinking : '';
            toolCalls = normalizeToolCalls(turnResult);
            serverToolCalls = normalizeServerToolCallRecords(turnResult?.serverToolCalls);
            context.observe(turnResult?.contextWindow);
            if (turnResult?.usage) {
              const stepUsage = normalizeUsage(turnResult.usage);
              stepOutputTokens = stepUsage.outputTokens;
              turnUsage = addUsage(turnUsage, stepUsage);
              sessionUsage = addUsage(sessionUsage, stepUsage);
              // 上下文窗口占用使用最近一次模型请求的输入用量。
              if (stepUsage.inputTokens > 0) {
                lastContextTokens = stepUsage.inputTokens;
                lastCachedTokens = stepUsage.cachedInputTokens;
                usageSource = 'measured';
                projection.measure(requestView.raw, lastContextTokens);
              }
              if (stepUsage.outputTokens > 0) {
                turnOutputTokens += stepUsage.outputTokens;
                modelGenDurationMs += llmDurationMs;
              }
            }
            context.effective();
            if (turnThinking.trim()) {
              stepRecord.thinkingDurationMs = firstThinkingAt > 0 && lastThinkingAt >= firstThinkingAt
                ? Math.max(1000, lastThinkingAt - firstThinkingAt)
                : Math.max(1000, llmDurationMs);
            }
          } else {
            const rawText = await textImpl({
              ...commonRequest,
              system: fallbackSys,
              // completeText defaults to a cap when undefined; worker fallback must opt out.
              maxTokens: commonRequest.maxTokens ?? null,
              prompt: serializeMessagesForTextFallback(requestView.messages)
            });
            const parsedCalls = extractFallbackToolCall(rawText);
            if (parsedCalls && parsedCalls.length) {
              toolCalls = parsedCalls;
              turnText = '';
            } else {
              turnText = String(rawText || '');
            }
          }
          break;
        } catch (attemptErr) {
          attemptStreaming = false;
          clearStreamPersistTimer();
          const retryRemainingMs = getRemainingMs();
          if (isContextOverflow(attemptErr)) {
            if (overflowRetried) throw makeCodedError('CONTEXT_UNCOMPACTABLE', 'Model rejected the context after one compression retry');
            overflowRetried = true;
            stepRecord.text = '';
            stepRecord.thinking = '';
            firstThinkingAt = lastThinkingAt = 0;
            requestView = await projection.prepare(step, true);
            attempt--;
            continue;
          }
          if (attempt >= maxAttempts || !isRetryableTurnError(attemptErr, { remainingMs: retryRemainingMs })) {
            throw attemptErr;
          }

          stepRecord.text = '';
          stepRecord.thinking = '';
          stepRecord.thinkingDurationMs = 0;
          firstThinkingAt = 0;
          lastThinkingAt = 0;
          lastStreamPersistAt = now();
          if (stepPushed) persistSession('running', 'thinking');

          const retryAfterMs = attemptErr.retryAfterMs;
          const backoffMs = Number.isFinite(retryAfterMs) && retryAfterMs >= 0
            ? retryAfterMs : 1500 * 2 ** (attempt - 1);
          emit({ phase: 'thinking', step, maxSteps: stepLimit, detail: `${stepLabel}: transient error, retrying (${attempt + 1}/${maxAttempts})` });
          await abortableDelay(Math.min(backoffMs, getRemainingMs()), signal);
        } finally {
          attemptStreaming = false;
          clearStreamPersistTimer();
        }
      }
    } catch (err) {
      if (stepPushed && !stepRecord.thinking && !stepRecord.text && !stepRecord.toolCalls.length) {
        currentTurn.steps.pop();
      }
      throw err;
    }

    ensureStepPushed();

    stepRecord.thinking = truncateText(turnThinking.trim(), MAX_THINKING_CHARS);
    stepRecord.text = truncateText(turnText, MAX_STEP_TEXT_CHARS);
    stepRecord.toolCalls = [...serverToolCalls];

    getRemainingMs();
    if (!toolCalls.length) {
      finalText = turnText.trim();
      if (!finalText) {
        const emptyMsg = turnThinking.trim() || stepOutputTokens > 0
          ? 'Model exhausted output/reasoning tokens without visible text response'
          : 'Model returned no text or tool calls';
        throw makeCodedError('EMPTY_RESPONSE', emptyMsg);
      }
      currentTurn.finalText = finalText;
      messages.push({ role: 'assistant', content: finalText });
      return true;
    }

    const toolTarget = tc => truncateText(
      tc.arguments?.path || tc.arguments?.pattern || tc.arguments?.command || tc.arguments?.query || '', 100
    );
    const pendingRecords = new Map();
    for (const tc of toolCalls) {
      const record = {
        id: tc.id,
        name: tc.name,
        args: sanitizeToolArgsForLog(tc.arguments),
        status: 'running',
        ok: null,
        summary: toolTarget(tc) || tc.name,
        output: ''
      };
      pendingRecords.set(tc.id, record);
      stepRecord.toolCalls.push(record);
    }
    messages.push({ role: 'assistant', content: turnText, toolCalls });
    persistSession('running', 'tool');

    // 只并行执行连续的只读工具，写入和命令仍按原顺序执行。
    const batches = [];
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      const isReadOnly = READ_ONLY_TOOL_NAMES.has(tc.name);
      const prev = batches[batches.length - 1];
      if (isReadOnly && prev && prev.parallel) {
        prev.items.push({ index: i, tc });
      } else {
        batches.push({ parallel: isReadOnly, items: [{ index: i, tc }] });
      }
    }

    const toolMessages = new Array(toolCalls.length);
    let nextToolMessage = 0;
    const recordToolResult = (index, tc, result, durationMs) => {
      Object.assign(pendingRecords.get(tc.id), formatToolCallRecord(tc, result, durationMs));
      toolMessages[index] = {
        role: 'tool',
        toolCallId: tc.id,
        tool_call_id: tc.id,
        name: tc.name,
        content: JSON.stringify(result)
      };
      while (toolMessages[nextToolMessage]) messages.push(toolMessages[nextToolMessage++]);
    };

    let commandTimedOut = false;
    const runSingleTool = async ({ index, tc }) => {
      getRemainingMs();
      const detailTarget = toolTarget(tc);
      emit({
        phase: 'tool',
        step,
        maxSteps: stepLimit,
        detail: `${stepLabel}: ${tc.name}${detailTarget ? `: ${detailTarget}` : ''}`
      });

      const toolStartedAt = now();
      const toolResult = await executeWorkspaceTool({
        name: tc.name,
        args: tc.arguments,
        workspaceRoot: realRoot,
        permission: effectivePermission,
        touchedFiles: turnTouchedMap,
        deadline,
        now,
        signal
      });
      const toolDurationMs = Math.max(0, now() - toolStartedAt);
      if (toolResult?.ok && (tc.name === 'write_file' || tc.name === 'edit_file') && toolResult.path) {
        recordTouchedFile(sessionTouchedMap, toolResult.path, toolResult.addedLines, toolResult.removedLines);
      }
      recordToolResult(index, tc, toolResult, toolDurationMs);
      if (toolResult?.timedOut) commandTimedOut = true;
      getRemainingMs();
      persistSession('running', 'tool');
    };

    try {
      for (const batch of batches) {
        getRemainingMs();
        if (batch.parallel && batch.items.length > 1) {
          const settled = await Promise.allSettled(batch.items.map(runSingleTool));
          const rejected = settled.find(result => result.status === 'rejected');
          if (rejected) throw rejected.reason;
        } else {
          await runSingleTool(batch.items[0]);
        }
      }
      getRemainingMs();
    } catch (err) {
      // 已启动的工具全部收敛后再补齐中断项，保持历史消息按调用顺序排列。
      for (let i = 0; i < toolCalls.length; i++) {
        if (!toolMessages[i]) recordToolResult(i, toolCalls[i], { ok: false, error: INTERRUPTED_TOOL_ERROR }, 0);
      }
      throw err;
    }

    if (stepLimit > 0 && step === stepLimit) {
      getRemainingMs();
      if (commandTimedOut) {
        throw makeCodedError('TIMEOUT', `Workspace command timed out at step ${step}`, { name: 'TimeoutError' });
      }
      truncatedByMaxSteps = true;
      finalText = turnText.trim() || `Reached maximum step limit (${stepLimit}) before final completion.`;
      currentTurn.finalText = finalText;
      return true;
    }
    return false;
  };

  try {
    persistSession('running', 'starting');
    for (let step = 1; !stepLimit || step <= stepLimit; step++) {
      if (await runStep(step)) break;
    }
    getRemainingMs();
    persistSession('completed', 'completed');
    emit({
      phase: 'completed', step: stepsExecuted, maxSteps: stepLimit,
      detail: truncatedByMaxSteps ? 'Reached step limit' : 'Completed'
    });
  } catch (err) {
    const failure = signal.aborted ? getSignalInterruption(signal) : err;
    const status = isAbortError(failure) ? 'aborted' : (isTimeoutError(failure) ? 'timeout' : 'failed');
    persistSession(status, status === 'aborted' ? 'aborted' : 'failed', failure?.message || String(failure), workerErrorCode(status, failure));
    throw failure;
  }

  const finalTouch = touchedMapToSummary(sessionTouchedMap);
  const finalTelemetry = currentTelemetry();
  return {
    ok: true,
    backend: 'api',
    sessionId: activeSessionId,
    target,
    providerName,
    model: resolvedModel,
    role,
    cwd: realRoot,
    permission: effectivePermission,
    text: finalText,
    touchedFiles: finalTouch.touchedFiles,
    totalAdded: finalTouch.totalAdded,
    totalRemoved: finalTouch.totalRemoved,
    usage: sessionUsage,
    turnUsage,
    ...context.fields(),
    compactionUsage,
    contextWindow: finalTelemetry.contextWindow,
    speedTps: finalTelemetry.speedTps,
    steps: stepsExecuted,
    truncatedByMaxSteps,
    durationMs: Math.max(0, now() - turnStartedAt)
  };
}

export function runCodexWorker(options = {}) {
  return runWithWorkerBudget(runCodexTurn, options, 'Codex worker');
}

async function runCodexTurn({
  target,
  parsedTarget,
  prompt,
  role = 'External Worker',
  cwd = process.cwd(),
  cwdConfirmed,
  permission = 'read-only',
  reasoningEffort = '',
  contextWindow,
  resolvedCodex,
  sessionId = '',
  runId = generateSessionId('run'),
  resumeSession = null,
  dataDir = defaultDataDir(),
  listCodexModelsFn = listCodexModels,
  runCodexExecFn = runCodexExec,
  home = homedir(),
  env = process.env,
  now = Date.now,
  onProgress,
  onSessionUpdate
}, { startedAt: turnStartedAt, signal, getRemainingMs }) {
  const parsed = parsedTarget || parseExternalTarget(target);
  if (parsed.kind !== 'codex') {
    throw makeCodedError('invalid-target', `Not a Codex target: ${target}`);
  }

  // 发现器收到取消后先清理探测进程树，不能提前返回终态。
  const codexInfo = resolvedCodex ?? await listCodexModelsFn({ home, env, signal, workspaceRoot: cwd });
  getRemainingMs();
  if (!codexInfo?.available || !codexInfo?.path) {
    throw makeCodedError('codex-unavailable', 'OpenAI Codex CLI or Desktop app is not installed or unavailable.');
  }

  const effectivePermission = resolveEffectivePermission(permission, permission);
  const resolvedCwd = isAbsolute(cwd) ? cwd : resolve(cwd);
  const realRoot = resolveSafeWorkspacePath(resolvedCwd, '.');
  const activeSessionId = resumeSession?.sessionId
    || ((sessionId && isValidSessionId(sessionId)) ? sessionId : generateSessionId('codex'));

  // For codex::default, omit -m so Codex follows its own config.toml; for codex::<slug>, pass EXACT case-sensitive slug
  const cliModel = parsed.isDefault ? '' : parsed.model;
  const displayModel = parsed.isDefault
    ? (codexInfo.defaultModel || resumeSession?.model || 'Codex')
    : parsed.model;
  const providerName = 'OpenAI Codex';
  const codexSource = codexInfo.source || resumeSession?.codexSource || '';

  const cleanRequestedEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '';
  if (cleanRequestedEffort && !isValidReasoningEffort(cleanRequestedEffort)) {
    throw makeCodedError('invalid-reasoning-effort', `Invalid reasoning effort: ${cleanRequestedEffort}`);
  }
  const effectiveEffort = cleanRequestedEffort || (typeof resumeSession?.reasoningEffort === 'string' ? resumeSession.reasoningEffort.trim() : '');

  const context = windowState(codexWindowInfo(codexInfo, displayModel, home, env), contextWindow, resumeSession);
  let warnings = [];
  let codexThreadId = typeof resumeSession?.codexThreadId === 'string' ? resumeSession.codexThreadId.trim() : '';
  let resumeCommand = typeof resumeSession?.resumeCommand === 'string' ? resumeSession.resumeCommand : '';
  if (codexThreadId && !resumeCommand) {
    resumeCommand = buildCodexResumeCommand({
      binPath: codexInfo.path,
      fromPath: Boolean(codexInfo.fromPath),
      sessionId: codexThreadId
    });
  }

  const baseSessionTouched = normalizeTouchedFilesList(resumeSession?.touchedFiles);
  let turnTouchedFiles = [];
  const mergeTouchedSummary = () => {
    const map = new Map();
    for (const tf of baseSessionTouched) {
      map.set(tf.path, { ...tf });
    }
    for (const tf of turnTouchedFiles) {
      const prev = map.get(tf.path) || { path: tf.path, added: 0, removed: 0 };
      map.set(tf.path, {
        path: tf.path,
        added: prev.added + (Number(tf.added) || 0),
        removed: prev.removed + (Number(tf.removed) || 0)
      });
    }
    return touchedMapToSummary(map);
  };

  const priorTurns = Array.isArray(resumeSession?.turns) ? structuredClone(resumeSession.turns) : [];
  const priorDurationMs = priorTurns.reduce((sum, t) => sum + (Number(t?.durationMs) || 0), 0);
  const sessionStartedAt = Number(resumeSession?.startedAt) || turnStartedAt;
  const priorUsage = normalizeUsage(resumeSession?.usage);
  let turnUsage = normalizeUsage(null);
  let sessionUsage = priorUsage;

  let lastContextTokens = Number(resumeSession?.contextWindow?.usedTokens) || 0;
  let lastCachedTokens = Number(resumeSession?.contextWindow?.cachedTokens) || 0;
  let currentSpeedTps = normalizeSpeedTps(resumeSession?.speedTps);

  const computeCurrentTelemetry = () => computeTelemetrySnapshot({
    lastInputTokens: lastContextTokens,
    lastCachedTokens,
    effectiveWindow: context.snapshot(),
    model: displayModel,
    outputTokens: turnUsage.outputTokens,
    generationDurationMs: Math.max(0, now() - turnStartedAt),
    explicitSpeedTps: currentSpeedTps
  });

  const initTelemetry = computeCurrentTelemetry();
  const currentTurn = {
    id: generateSessionId('turn'),
    runId,
    maxSteps: 0,
    truncatedByMaxSteps: false,
    prompt: String(prompt ?? ''),
    startedAt: turnStartedAt,
    finishedAt: null,
    durationMs: 0,
    status: 'running',
    error: '',
    steps: [],
    finalText: '',
    touchedFiles: [],
    usage: turnUsage,
    contextWindow: initTelemetry.contextWindow,
    speedTps: initTelemetry.speedTps
  };
  const turns = [...priorTurns, currentTurn];

  const emit = evt => {
    if (typeof onProgress === 'function') {
      try { onProgress(evt); } catch {}
    }
  };

  const persistSession = (status, phase, errorMsg = '', errorCode = '') => {
    const ts = now();
    const turnDur = Math.max(0, ts - turnStartedAt);
    const isTerminal = status !== 'running';
    const telemetry = computeCurrentTelemetry();
    const sessionTouch = mergeTouchedSummary();

    currentTurn.status = status;
    currentTurn.error = errorMsg;
    currentTurn.errorCode = errorCode;
    currentTurn.durationMs = turnDur;
    currentTurn.finishedAt = isTerminal ? ts : null;
    currentTurn.usage = turnUsage;
    Object.assign(currentTurn, context.fields());
    currentTurn.contextWindow = telemetry.contextWindow;
    currentTurn.speedTps = telemetry.speedTps;
    currentTurn.touchedFiles = turnTouchedFiles;
    currentTurn.warnings = warnings;

    const sessionRecord = {
      version: 2,
      backend: 'codex',
      sessionId: activeSessionId,
      runId,
      error: errorMsg,
      errorCode,
      role,
      target: parsed.canonical,
      providerName,
      model: displayModel,
      codexSource,
      warnings,
      codexThreadId,
      reasoningEffort: effectiveEffort,
      resumeCommand,
      cwd: realRoot,
      cwdConfirmed: cwdConfirmed === undefined ? resumeSession?.cwdConfirmed === true : Boolean(cwdConfirmed),
      permission: effectivePermission,
      status,
      phase,
      step: currentTurn.steps.length,
      maxSteps: 0,
      truncatedByMaxSteps: false,
      startedAt: sessionStartedAt,
      updatedAt: ts,
      finishedAt: isTerminal ? ts : null,
      durationMs: priorDurationMs + turnDur,
      usage: sessionUsage,
      ...context.fields(),
      contextWindow: telemetry.contextWindow,
      speedTps: telemetry.speedTps,
      touchedFiles: sessionTouch.touchedFiles,
      totalAdded: sessionTouch.totalAdded,
      totalRemoved: sessionTouch.totalRemoved,
      turns
    };
    writeSessionRecord(dataDir, activeSessionId, sessionRecord);
    if (typeof onSessionUpdate === 'function') {
      try { onSessionUpdate(sessionRecord); } catch {}
    }
    return sessionRecord;
  };

  persistSession('running', 'starting');
  emit({ phase: 'starting', step: 0, detail: `Starting OpenAI Codex (${displayModel})` });

  try {
    const result = await runCodexExecFn({
      binPath: codexInfo.path,
      fromPath: Boolean(codexInfo.fromPath),
      prompt,
      cwd: realRoot,
      permission: effectivePermission,
      model: cliModel,
      reasoningEffort: effectiveEffort,
      requestedContextWindow: context.fields().requestedContextWindow,
      sessionId: codexThreadId,
      timeoutMs: turnTimeoutMs(getRemainingMs()),
      signal,
      env,
      now,
      onStepUpdate: snap => {
        if (signal.aborted) return;
        if (snap.threadId) codexThreadId = snap.threadId;
        if (snap.resumeCommand) resumeCommand = snap.resumeCommand;
        if (snap.contextWindowFallback) {
          context.useNative();
          warnings = [snap.warning];
        }
        // Some CLI events merely echo the supplied budget, not the native capacity.
        if (snap.contextWindow !== context.fields().requestedContextWindow || warnings.length) context.observe(snap.contextWindow);
        if (Array.isArray(snap.steps)) currentTurn.steps = snap.steps;
        if (typeof snap.finalText === 'string' && snap.finalText) currentTurn.finalText = snap.finalText;
        if (Array.isArray(snap.touchedFiles)) turnTouchedFiles = normalizeTouchedFilesList(snap.touchedFiles);
        if (snap.usage) {
          turnUsage = normalizeUsage(snap.usage);
          sessionUsage = addUsage(priorUsage, turnUsage);
        }
        if (typeof snap.lastInputTokens === 'number' && snap.lastInputTokens > 0) {
          lastContextTokens = snap.lastInputTokens;
          lastCachedTokens = Number(snap.lastCachedTokens) || 0;
        }
        if (typeof snap.speedTps === 'number' && Number.isFinite(snap.speedTps) && snap.speedTps > 0) {
          currentSpeedTps = snap.speedTps;
        }
        const livePhase = snap.phase === 'completed' ? 'thinking' : (snap.phase || 'thinking');
        persistSession('running', livePhase);
        emit({ phase: livePhase, step: currentTurn.steps.length, detail: snap.eventType || livePhase });
      }
    });

    if (result.threadId) codexThreadId = result.threadId;
    if (result.resumeCommand) {
      resumeCommand = result.resumeCommand;
    } else if (codexThreadId) {
      resumeCommand = buildCodexResumeCommand({
        binPath: codexInfo.path,
        fromPath: Boolean(codexInfo.fromPath),
        sessionId: codexThreadId
      });
    }
    if (result.contextWindowFallback) context.useNative();
    if (Array.isArray(result.warnings)) warnings = result.warnings;
    if (result.contextWindow !== context.fields().requestedContextWindow || result.contextWindowFallback) context.observe(result.contextWindow);
    if (Array.isArray(result.steps)) currentTurn.steps = result.steps;
    currentTurn.finalText = String(result.text || '').trim();
    if (Array.isArray(result.touchedFiles)) turnTouchedFiles = normalizeTouchedFilesList(result.touchedFiles);
    if (result.usage) {
      turnUsage = normalizeUsage(result.usage);
      sessionUsage = addUsage(priorUsage, turnUsage);
    }
    if (typeof result.lastInputTokens === 'number' && result.lastInputTokens > 0) {
      lastContextTokens = result.lastInputTokens;
      lastCachedTokens = Number(result.lastCachedTokens) || 0;
    }
    if (typeof result.speedTps === 'number' && Number.isFinite(result.speedTps) && result.speedTps > 0) {
      currentSpeedTps = result.speedTps;
    }

    getRemainingMs();
    context.effective();
    const finalRecord = persistSession('completed', 'completed');
    emit({ phase: 'completed', step: currentTurn.steps.length, detail: 'Completed' });

    return {
      ok: true,
      backend: 'codex',
      sessionId: activeSessionId,
      codexThreadId,
      codexSource,
      reasoningEffort: effectiveEffort,
      resumeCommand,
      target: parsed.canonical,
      providerName,
      model: displayModel,
      role,
      cwd: realRoot,
      permission: effectivePermission,
      text: currentTurn.finalText,
      touchedFiles: finalRecord.touchedFiles,
      totalAdded: finalRecord.totalAdded,
      totalRemoved: finalRecord.totalRemoved,
      usage: sessionUsage,
      turnUsage,
      ...context.fields(),
      warnings,
      contextWindow: finalRecord.contextWindow,
      speedTps: finalRecord.speedTps,
      steps: currentTurn.steps.length,
      truncatedByMaxSteps: false,
      durationMs: Math.max(0, now() - turnStartedAt)
    };
  } catch (err) {
    const failure = signal.aborted ? getSignalInterruption(signal) : err;
    const status = isAbortError(failure) ? 'aborted' : (isTimeoutError(failure) ? 'timeout' : 'failed');
    persistSession(status, status === 'aborted' ? 'aborted' : 'failed', failure?.message || String(failure), workerErrorCode(status, failure));
    throw failure;
  }
}

export function createExternalAgentService({
  dataDir = defaultDataDir(),
  home = homedir(),
  providerStore,
  completeAgentTurnFn,
  completeTextFn,
  summarizeFn,
  listCodexModelsFn = listCodexModels,
  runCodexExecFn = runCodexExec,
  fetcher,
  env = process.env,
  now = () => Date.now(),
  cooldownMs = DEFAULT_COOLDOWN_MS
} = {}) {
  const store = providerStore || createAiProvidersStore(dataDir);
  const ownerId = generateSessionId('svc');
  const activeControllers = new Map();
  const activeRuns = new Map();
  const waiters = new Set();
  let shutdownPromise;
  const completedResults = new Map();
  const completedByRunId = new Map();
  const healthMap = new Map();

  function cacheCompletedResult(payload) {
    for (const [cache, id] of [[completedResults, payload.sessionId], [completedByRunId, payload.runId]]) {
      cache.delete(id);
      cache.set(id, payload);
      if (cache.size > MAX_COMPLETED_CACHE) cache.delete(cache.keys().next().value);
    }
  }

  function removeCompletedResults(matchesSessionId) {
    let removed = false;
    for (const cache of [completedResults, completedByRunId]) {
      for (const [id, payload] of cache) {
        if (matchesSessionId(payload.sessionId)) {
          cache.delete(id);
          removed = true;
        }
      }
    }
    return removed;
  }

  function getHealthEntry(key) {
    let entry = healthMap.get(key);
    if (!entry) {
      entry = {
        ewmaLatencyMs: 0,
        successCount: 0,
        failureCount: 0,
        lastStatus: 'idle',
        lastError: '',
        lastUsedAt: 0,
        cooldownUntil: 0
      };
      healthMap.set(key, entry);
    }
    return entry;
  }

  function recordSuccess(key, latencyMs) {
    const entry = getHealthEntry(key);
    const ms = Math.max(0, Number(latencyMs) || 0);
    entry.ewmaLatencyMs = entry.successCount === 0
      ? ms
      : Math.round(EWMA_ALPHA * ms + (1 - EWMA_ALPHA) * entry.ewmaLatencyMs);
    entry.successCount += 1;
    entry.lastStatus = 'ok';
    entry.lastError = '';
    entry.lastUsedAt = now();
    entry.cooldownUntil = 0;
  }

  function recordFailure(key, err, status) {
    const entry = getHealthEntry(key);
    entry.failureCount += 1;
    entry.lastStatus = 'error';
    entry.lastError = String(err?.message || err || 'Failed').slice(0, 240);
    entry.lastUsedAt = now();
    if (isRateLimitOrOverloadError(err, status)) {
      entry.cooldownUntil = now() + cooldownMs;
    }
  }

  function isInCooldown(key) {
    const entry = healthMap.get(key);
    return Boolean(entry && entry.cooldownUntil > now());
  }

  function isFeatureEnabled(settings) {
    return settings.enabled !== false && settings.externalSubagents === true;
  }

  function makeDisabledResponse() {
    return {
      ok: false,
      code: 'disabled',
      error: DISABLED_ERROR_MESSAGE
    };
  }

  function resolveProviderName(providerId) {
    const cleanId = typeof providerId === 'string' ? providerId.trim() : '';
    if (!cleanId) return '';
    try {
      if (typeof store.get === 'function') {
        const found = store.get(cleanId);
        if (found?.name) return found.name;
      } else if (typeof store.list === 'function') {
        const found = store.list().find(p => p.id === cleanId);
        if (found?.name) return found.name;
      }
    } catch {}
    return cleanId;
  }

  function liveRecordIsActive(record) {
    return record.ownerId === ownerId
      ? activeControllers.has(record.runId)
      : isPidAlive(record.pid);
  }

  function sessionFileExists(sessionId) {
    return isValidSessionId(sessionId) && existsSync(sessionFilePath(dataDir, sessionId));
  }

  function verifySessionExists(sessionId) {
    if (!sessionFileExists(sessionId)) throw makeCodedError('session-not-found', 'Worker session no longer exists: ' + sessionId);
  }

  function readSessionFinal(entry, session) {
    const { sessionId, runId } = entry;
    if (!session || (session.sessionId && session.sessionId !== sessionId)) return null;
    const sessionRunId = currentSessionRunId(session);
    const turns = Array.isArray(session.turns) ? session.turns : [];
    // 无 runId 的旧会话只能纠正早于终态的占位，不能纠正刚从旧会话发起的新续跑。
    const legacyFinal = !sessionRunId && entry.status === 'running' && !entry.resumedFromLegacy
      && (Number(session.finishedAt ?? session.updatedAt) || 0) >= (Number(entry.updatedAt ?? entry.startedAt) || 0);
    const sameRun = !runId || runId === sessionRunId || legacyFinal;
    const turn = !runId || legacyFinal ? turns.at(-1) : turns.find(item => item?.runId === runId);
    const terminal = sameRun && FINAL_WORKER_STATUSES.has(session.status)
      ? session : (FINAL_WORKER_STATUSES.has(turn?.status) ? turn : null);
    if (!terminal) return null;

    const { turns: _turns, ...detail } = sameRun ? buildNormalizedSessionDetail(session) : {};
    const touchedFiles = normalizeTouchedFilesList(terminal.touchedFiles);
    return {
      ...entry,
      ...detail,
      sessionId,
      runId: runId || sessionRunId,
      status: terminal.status,
      phase: terminal.phase || terminal.status,
      step: terminal.step ?? turn?.steps?.length ?? 0,
      maxSteps: terminal.maxSteps ?? turn?.maxSteps,
      startedAt: terminal.startedAt ?? entry.startedAt,
      updatedAt: terminal.updatedAt ?? terminal.finishedAt ?? entry.updatedAt,
      finishedAt: terminal.finishedAt ?? null,
      durationMs: Number(terminal.durationMs) || 0,
      usage: normalizeUsage(terminal.usage),
      contextWindow: normalizeContextWindow(terminal.contextWindow, detail.model || entry.model),
      speedTps: normalizeSpeedTps(terminal.speedTps),
      touchedFiles,
      totalAdded: terminal.totalAdded ?? touchedFiles.reduce((sum, item) => sum + item.added, 0),
      totalRemoved: terminal.totalRemoved ?? touchedFiles.reduce((sum, item) => sum + item.removed, 0),
      truncatedByMaxSteps: terminal.truncatedByMaxSteps ?? turn?.truncatedByMaxSteps,
      summary: truncateText(turn?.finalText ?? terminal.summary ?? '', 400),
      error: terminal.error || '',
      errorCode: terminal.errorCode || ''
    };
  }

  function readPublishedFinal(entry, session) {
    const { sessionId, runId } = entry;
    if ((runId && !isValidWorkerId(runId)) || !sessionFileExists(sessionId)) return null;
    const indexed = runId && readWorkerStatusRecord(dataDir, sessionId, runId);
    if (FINAL_WORKER_STATUSES.has(indexed?.status)) return indexed;
    const latest = readWorkerStatusRecord(dataDir, sessionId);
    if (FINAL_WORKER_STATUSES.has(latest?.status) && (!runId || latest.runId === runId)) return latest;
    return readSessionFinal(entry, session === undefined ? readSessionRecord(dataDir, sessionId) : session);
  }

  function sessionIsActive(snap, sessionId, session) {
    const entries = snap.active.filter(r => r.sessionId === sessionId);
    return entries.length
      ? entries.some(entry => !readPublishedFinal(entry, session) && liveRecordIsActive(entry))
      : activeControllers.has(sessionId);
  }

  // 更新共享快照时必须持有 live-status.lock。新会话可以先占位，续跑必须验证原会话仍存在。
  function writeLiveActive(snap, record, isResume) {
    snap.active = [record, ...snap.active.filter(r => r.sessionId !== record.sessionId)];
    snap.recent = snap.recent.filter(r => r.sessionId !== record.sessionId);
    writeLiveStatusSnapshot(dataDir, snap, isResume ? () => verifySessionExists(record.sessionId) : undefined);
  }

  // 会话先落盘；两个终态索引与删除共用 run-status.lock，避免检查后再建出已删除的目录。
  function writeRunStatusFiles(record) {
    const { sessionId, runId } = record;
    if (!isValidWorkerId(runId) || !sessionFileExists(sessionId)) return;
    const statusDir = sessionStatusPath(dataDir, sessionId);
    for (const key of [runId, 'latest']) {
      try {
        atomicWriteJson(join(statusDir, key + '.json'), record, {
          mode: 0o600, dirMode: 0o700,
          beforeCommit: () => {
            verifySessionExists(sessionId);
            if (key === 'latest') {
              const storedRunId = currentSessionRunId(readSessionRecord(dataDir, sessionId));
              if (storedRunId && storedRunId !== runId) throw makeCodedError('session-advanced', 'Session has advanced to another run');
            }
          }
        });
      } catch {
        // 单个索引写入失败不会阻止另一个，也不影响用会话文件恢复终态。
      }
    }
  }

  function writeLiveFinal(snap, record) {
    const index = snap.active.findIndex(r => r.runId === record.runId && r.sessionId === record.sessionId);
    // 续跑或删除可能已经替换占位，不得覆盖新一轮或恢复已清除的记录。
    if (index < 0 || !sessionFileExists(record.sessionId)) return;
    snap.active.splice(index, 1);
    snap.recent = [record, ...snap.recent.filter(r => r.sessionId !== record.sessionId)];
    writeLiveStatusSnapshot(dataDir, snap, () => verifySessionExists(record.sessionId));
    cleanupAbortMarkers([record.runId, record.sessionId]);
  }

  function upsertLiveActive(record) {
    try {
      withLiveStatusLock(dataDir, () => {
        const snap = readLiveStatusSnapshot(dataDir);
        const index = snap.active.findIndex(r => r.runId === record.runId && r.sessionId === record.sessionId);
        if (index < 0 || !sessionFileExists(record.sessionId)) return;
        snap.active[index] = record;
        writeLiveStatusSnapshot(dataDir, snap, () => verifySessionExists(record.sessionId));
      }, { timeoutMs: 0 });
    } catch {
      // 实时进度是辅助信息，不得阻塞后端执行。
    }
  }

  // 删除同时持有两把锁；终态发布先释放索引锁，再尝试获取共享快照锁。
  function withSessionMutation(fn) {
    return withLiveStatusLock(dataDir, () => withRunStatusLock(dataDir, fn));
  }

  async function finalizeLiveRecord(record) {
    try {
      withRunStatusLock(dataDir, () => writeRunStatusFiles(record));
    } catch {
      // 索引锁不可用时，已落盘的会话仍可用于对账。
    }
    for (let attempt = 1; attempt <= LIVE_STATUS_FINALIZE_ATTEMPTS; attempt++) {
      try {
        withLiveStatusLock(dataDir, () => writeLiveFinal(readLiveStatusSnapshot(dataDir), record), { timeoutMs: 0 });
        return;
      } catch (err) {
        // 共享快照发布失败不改变执行结果，读取时仍可对账。
        if (err?.code !== 'LOCK_TIMEOUT' || attempt === LIVE_STATUS_FINALIZE_ATTEMPTS) return;
      }
      await abortableDelay(attempt * LIVE_STATUS_LOCK_BACKOFF_MS);
    }
  }

  function cleanupAbortMarkers(ids) {
    for (const id of ids) {
      if (!id || !isValidWorkerId(id)) continue;
      for (const candidate of [abortMarkerPath(dataDir, id), join(dataDir, 'external-workers', 'abort', id)]) {
        try {
          if (existsSync(candidate)) unlinkSync(candidate);
        } catch {}
      }
    }
  }

  function hasAbortMarker(ids) {
    for (const id of ids) {
      if (!id || !isValidWorkerId(id)) continue;
      if (existsSync(abortMarkerPath(dataDir, id)) || existsSync(join(dataDir, 'external-workers', 'abort', id))) {
        return true;
      }
    }
    return false;
  }

  function resolveTargetOrDefault(rawTarget, settings) {
    const candidate = (typeof rawTarget === 'string' && rawTarget.trim())
      ? rawTarget.trim()
      : settings.externalWorkerTarget;
    const parsed = parseExternalTarget(candidate);
    if (parsed.kind === 'empty') {
      throw makeCodedError('target-required', 'No external worker target specified or configured in settings');
    }
    if (parsed.kind === 'invalid') {
      throw makeCodedError('invalid-target', parsed.error || 'Invalid external target');
    }
    return parsed;
  }

  async function listWorkers({ forceCodexCatalog = false, signal, cwd } = {}) {
    if (signal?.aborted) throw getSignalInterruption(signal);
    const settings = readExternalSubagentSettings(dataDir);
    const enabled = isFeatureEnabled(settings);
    const rawProviders = typeof store.list === 'function' ? store.list() : [];
    const providers = rawProviders.map(p => ({
      id: p.id,
      name: p.name,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      hasApiKey: Boolean(p.apiKey),
      models: Array.isArray(p.models) ? [...p.models] : []
    }));

    let codex;
    try {
      codex = await listCodexModelsFn({ force: Boolean(forceCodexCatalog), home, env, signal, workspaceRoot: cwd });
    } catch {
      codex = {
        available: false,
        path: '',
        version: '',
        source: '',
        fromPath: false,
        hasCodexHome: false,
        defaultModel: '',
        defaultEffort: '',
        defaultContextWindow: null,
        models: []
      };
    }
    if (signal?.aborted) throw getSignalInterruption(signal);

    const parsedConfigured = parseExternalTarget(settings.externalWorkerTarget);
    const configured = parsedConfigured.kind === 'codex'
      ? {
          backend: 'codex',
          target: settings.externalWorkerTarget,
          providerName: 'OpenAI Codex',
          model: parsedConfigured.isDefault ? (codex.defaultModel || 'Codex') : parsedConfigured.model,
          reasoningEffort: settings.externalCodexEffort || codex.defaultEffort || '',
          permissionCeiling: settings.externalPermission
        }
      : {
          backend: parsedConfigured.kind === 'api' ? 'api' : '',
          target: settings.externalWorkerTarget,
          providerName: parsedConfigured.kind === 'api' ? resolveProviderName(parsedConfigured.providerId) : '',
          model: parsedConfigured.kind === 'api' ? parsedConfigured.model : '',
          reasoningEffort: '',
          permissionCeiling: settings.externalPermission
        };

    const live = getWorkerStatus();
    return {
      ok: true,
      enabled,
      settings,
      configured,
      codex,
      providers,
      activeWorkers: live.active,
      recentWorkers: live.recent
    };
  }

  function requireAskText(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) throw makeCodedError('EMPTY_RESPONSE', 'Model returned no text');
    return text;
  }

  async function ask({
    target = '',
    prompt,
    systemPrompt = '',
    reasoningEffort = '',
    contextWindow,
    timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
    enableProviderWebSearch = true,
    signal,
    ignoreDisabled = false,
    ignoreCooldown = false
  } = {}) {
    const settings = readExternalSubagentSettings(dataDir);
    if (!ignoreDisabled && !isFeatureEnabled(settings)) {
      return makeDisabledResponse();
    }
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, code: 'prompt-required', error: 'Prompt must be a non-empty string' };
    }

    let parsed;
    try {
      parsed = resolveTargetOrDefault(target, settings);
    } catch (err) {
      return { ok: false, code: err.code || 'invalid-target', error: err.message };
    }

    const key = parsed.canonical;
    if (!ignoreCooldown && isInCooldown(key)) {
      const entry = healthMap.get(key);
      return {
        ok: false,
        code: 'cooldown',
        target: key,
        error: `Target ${key} is in cooldown for ${Math.max(1, Math.ceil((entry.cooldownUntil - now()) / 1000))}s`
      };
    }

    const startedAt = now();
    try {
      requestedWindow(contextWindow);
      if (parsed.kind === 'codex') {
        const codexInfo = await listCodexModelsFn({ home, env, signal });
        if (!codexInfo?.available || !codexInfo?.path) {
          return {
            ok: false,
            code: 'codex-unavailable',
            target: key,
            error: 'OpenAI Codex CLI or Desktop app is not installed or unavailable.'
          };
        }
        const rawEffort = (typeof reasoningEffort === 'string' && reasoningEffort.trim())
          ? reasoningEffort.trim()
          : settings.externalCodexEffort;
        if (rawEffort && !isValidReasoningEffort(rawEffort)) {
          return {
            ok: false,
            code: 'invalid-reasoning-effort',
            target: key,
            error: `Invalid reasoning effort: ${rawEffort}`
          };
        }
        const cliModel = parsed.isDefault ? '' : parsed.model;
        const displayModel = parsed.isDefault ? (codexInfo.defaultModel || 'Codex') : parsed.model;
        const context = windowState(codexWindowInfo(codexInfo, displayModel, home, env), contextWindow);
        const combinedPrompt = (typeof systemPrompt === 'string' && systemPrompt.trim())
          ? `${systemPrompt.trim()}\n\n${prompt}`
          : prompt;
        const res = await runCodexExecFn({
          binPath: codexInfo.path,
          fromPath: Boolean(codexInfo.fromPath),
          prompt: combinedPrompt,
          cwd: process.cwd(),
          permission: 'read-only',
          model: cliModel,
          reasoningEffort: rawEffort || '',
          requestedContextWindow: context.fields().requestedContextWindow,
          timeoutMs,
          signal,
          env,
          now
        });
        const text = requireAskText(res?.text);
        const durationMs = Math.max(0, now() - startedAt);
        if (res.contextWindowFallback) context.useNative();
        if (res.contextWindow !== context.fields().requestedContextWindow || res.contextWindowFallback) context.observe(res.contextWindow);
        const telemetry = computeTelemetrySnapshot({
          lastInputTokens: res.lastInputTokens || 0,
          lastCachedTokens: res.lastCachedTokens || 0,
          effectiveWindow: context.effective(),
          model: displayModel,
          outputTokens: res.usage?.outputTokens || 0,
          generationDurationMs: durationMs,
          explicitSpeedTps: res.speedTps
        });
        recordSuccess(key, durationMs);
        return {
          ok: true,
          backend: 'codex',
          target: key,
          providerName: 'OpenAI Codex',
          model: displayModel,
          codexSource: codexInfo.source || '',
          reasoningEffort: rawEffort || '',
          warnings: res.warnings || [],
          threadId: res.threadId || '',
          resumeCommand: res.resumeCommand || '',
          text,
          usage: normalizeUsage(res.usage),
          contextWindow: telemetry.contextWindow,
          speedTps: telemetry.speedTps,
          durationMs
        };
      }

      const resolved = await resolveProviderModel(store, key);
      if (!resolved?.ok) {
        return {
          ok: false,
          code: resolved?.code || 'provider-error',
          target: key,
          error: resolved?.error || `Failed to resolve model ${key}`
        };
      }

      const providerName = resolved.provider?.name || resolveProviderName(parsed.providerId);
      const model = resolved.model || parsed.model;
      const context = windowState(directWindowInfo(resolved, model), contextWindow);
      const useProviderWebSearch = enableProviderWebSearch !== false;
      const askAgentTurnImpl = typeof completeAgentTurnFn === 'function'
        ? completeAgentTurnFn
        : (typeof completeTextFn === 'function'
          ? null
          : (typeof aiProvider.completeAgentTurn === 'function' ? aiProvider.completeAgentTurn : null));

      if (askAgentTurnImpl) {
        const turn = await askAgentTurnImpl({
          provider: resolved.protocol,
          protocol: resolved.protocol,
          baseUrl: resolved.baseUrl,
          model,
          system: systemPrompt || '',
          systemPrompt: systemPrompt || '',
          messages: [{ role: 'user', content: prompt }],
          tools: [],
          apiKey: resolved.apiKey || '',
          enableProviderWebSearch: useProviderWebSearch,
          fetcher,
          home,
          env,
          signal,
          timeoutMs
        });
        if (turn && turn.ok === false) {
          throw makeCodedError(turn.code || 'ask-failed', turn.error || 'External ask failed', {
            ...(turn.status !== undefined ? { status: turn.status } : {})
          });
        }
        const durationMs = Math.max(0, now() - startedAt);
        const usage = normalizeUsage(turn?.usage);
        context.observe(turn?.contextWindow);
        const telemetry = computeTelemetrySnapshot({
          lastInputTokens: usage.inputTokens,
          lastCachedTokens: usage.cachedInputTokens,
          effectiveWindow: context.effective(),
          model,
          outputTokens: usage.outputTokens,
          generationDurationMs: durationMs
        });
        const serverToolCalls = normalizeServerToolCallRecords(turn?.serverToolCalls);
        const text = requireAskText(turn?.text ?? turn?.content);
        recordSuccess(key, durationMs);
        return {
          ok: true,
          backend: 'api',
          target: key,
          providerName,
          model,
          text,
          ...(serverToolCalls.length ? { serverToolCalls } : {}),
          usage,
          contextWindow: telemetry.contextWindow,
          speedTps: telemetry.speedTps,
          durationMs
        };
      }

      const textImpl = typeof completeTextFn === 'function' ? completeTextFn : aiProvider.completeText;
      const answer = await textImpl({
        provider: resolved.protocol,
        protocol: resolved.protocol,
        baseUrl: resolved.baseUrl,
        model,
        system: systemPrompt || '',
        prompt,
        apiKey: resolved.apiKey || '',
        fetcher,
        home,
        env,
        signal,
        timeoutMs
      });
      const text = requireAskText(answer);
      const durationMs = Math.max(0, now() - startedAt);
      recordSuccess(key, durationMs);
      return {
        ok: true,
        backend: 'api',
        target: key,
        providerName,
        model,
        text,
        usage: normalizeUsage(null),
        contextWindow: computeTelemetrySnapshot({ model, effectiveWindow: context.effective() }).contextWindow,
        speedTps: null,
        durationMs
      };
    } catch (err) {
      const durationMs = Math.max(0, now() - startedAt);
      if (err?.name !== 'AbortError' && err?.code !== 'ABORT_ERR') {
        recordFailure(key, err, err?.status);
      }
      return {
        ok: false,
        code: err?.code || (err?.name === 'AbortError' ? 'ABORT_ERR' : 'ask-failed'),
        target: key,
        durationMs,
        error: err?.message || String(err)
      };
    }
  }

  function prepareTrackedWorker({
    parsedTarget,
    prompt,
    role,
    cwd,
    effectivePermission,
    permissionClamped,
    reasoningEffort = '',
    contextWindow,
    maxTokens,
    resolvedProvider,
    resolvedCodex,
    maxSteps,
    timeoutMs,
    enableProviderWebSearch = true,
    signal,
    onProgress,
    isAsync,
    requireExplicitCwdAt,
    explicitCwd,
    resumeSession = null
  }, lockedSnapshot = null) {
    if (shutdownPromise) return { error: { ok: false, code: 'SERVER_CLOSING', error: 'Worker service is shutting down' } };
    if (signal?.aborted) return { error: { ok: false, code: 'ABORTED', error: createAbortError(signal.reason).message } };
    if (activeRuns.size >= MAX_CONCURRENT_ACTIVE_RUNS) {
      return { error: { ok: false, code: 'TOO_MANY_ACTIVE_WORKERS', error: `At most ${MAX_CONCURRENT_ACTIVE_RUNS} workers may run concurrently` } };
    }
    let resolvedCwd;
    try {
      resolvedCwd = resolveSafeWorkspacePath(resolve(cwd), '.');
      if (requireExplicitCwdAt && !explicitCwd && effectivePermission !== 'read-only'
          && relative(realpathSync(requireExplicitCwdAt), resolvedCwd) === '') {
        const cwdWarning = 'Writable workers must specify cwd explicitly when the resolved directory is the plugin install directory.';
        return { error: { ok: false, code: 'CWD_REQUIRED', error: cwdWarning, cwdWarning } };
      }
    } catch (err) {
      return { error: { ok: false, code: err?.code || 'invalid-cwd', error: err?.message || String(err) } };
    }
    const startedAt = now();
    const isCodex = parsedTarget.kind === 'codex';
    const backend = isCodex ? 'codex' : 'api';
    const currentSessionId = resumeSession?.sessionId || generateSessionId(isCodex ? 'codex' : 'ext');
    const runId = `${generateSessionId('run')}_${currentSessionId}`;
    const abortCheckIds = new Set([runId, currentSessionId]);

    const providerName = resumeSession?.providerName || (isCodex ? 'OpenAI Codex' : resolveProviderName(parsedTarget.providerId));
    const model = (isCodex ? (parsedTarget.isDefault ? resolvedCodex?.defaultModel : parsedTarget.model) : resolvedProvider?.model)
      || parsedTarget.model || resumeSession?.model || (isCodex ? 'Codex' : '');
    let context;
    try {
      const info = isCodex ? codexWindowInfo(resolvedCodex, model, home, env) : directWindowInfo(resolvedProvider, model);
      context = windowState(info, contextWindow, resumeSession);
    } catch (err) {
      return { error: { ok: false, code: err.code, error: err.message, requested: err.requested, hardLimit: err.hardLimit } };
    }
    const stepLimit = isCodex ? 0 : normalizeMaxSteps(maxSteps);
    const initialTouch = normalizeTouchedFilesList(resumeSession?.touchedFiles);
    let initAdded = 0;
    let initRemoved = 0;
    for (const tf of initialTouch) {
      initAdded += tf.added;
      initRemoved += tf.removed;
    }

    const liveRecord = {
      sessionId: currentSessionId,
      runId,
      pid: process.pid,
      ownerId,
      ...(resumeSession && !currentSessionRunId(resumeSession) ? { resumedFromLegacy: true } : {}),
      backend,
      role,
      target: parsedTarget.canonical,
      providerName,
      model,
      ...(isCodex ? {
        codexSource: resumeSession?.codexSource || '',
        codexThreadId: resumeSession?.codexThreadId || '',
        reasoningEffort: reasoningEffort || resumeSession?.reasoningEffort || '',
        resumeCommand: resumeSession?.resumeCommand || ''
      } : {}),
      cwd: resolvedCwd,
      cwdConfirmed: Boolean(explicitCwd),
      permission: effectivePermission,
      status: 'running',
      phase: 'starting',
      step: 0,
      maxSteps: stepLimit,
      startedAt: Number(resumeSession?.startedAt) || startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      durationMs: Number(resumeSession?.durationMs) || 0,
      usage: normalizeUsage(resumeSession?.usage),
      ...context.fields(),
      contextWindow: computeTelemetrySnapshot({
        effectiveWindow: context.effective(),
        lastInputTokens: resumeSession?.contextWindow?.usedTokens,
        lastCachedTokens: resumeSession?.contextWindow?.cachedTokens,
        usageSource: resumeSession?.contextWindow?.usageSource,
        compactionRevision: resumeSession?.contextWindow?.compactionRevision
      }).contextWindow,
      speedTps: normalizeSpeedTps(resumeSession?.speedTps),
      touchedFiles: initialTouch,
      totalAdded: initAdded,
      totalRemoved: initRemoved,
      summary: '',
      error: '',
      errorCode: ''
    };
    const controller = new AbortController();
    const reserve = snap => {
      cleanupAbortMarkers(abortCheckIds);
      writeLiveActive(snap, liveRecord, Boolean(resumeSession));
      activeControllers.set(runId, controller);
      activeControllers.set(currentSessionId, controller);
    };
    if (lockedSnapshot) reserve(lockedSnapshot);
    else withLiveStatusLock(dataDir, () => reserve(readLiveStatusSnapshot(dataDir)));

    const onParentAbort = () => controller.abort(createAbortError(signal?.reason));
    if (signal && !isAsync) {
      if (signal.aborted) onParentAbort();
      else signal.addEventListener('abort', onParentAbort, { once: true });
    }

    const pollTimer = setInterval(() => {
      if (hasAbortMarker(abortCheckIds)) {
        controller.abort(createAbortError('Aborted by user'));
      }
    }, ABORT_POLL_MS);
    // Detached runs should not keep an otherwise idle process alive.
    if (isAsync) pollTimer.unref?.();

    let sessionFinalWritten = false;
    const syncFromSession = sess => {
      if (FINAL_WORKER_STATUSES.has(sess.status)) sessionFinalWritten = true;
      liveRecord.backend = sess.backend || liveRecord.backend;
      liveRecord.providerName = sess.providerName || liveRecord.providerName;
      liveRecord.model = sess.model || liveRecord.model;
      if (sess.codexSource) liveRecord.codexSource = sess.codexSource;
      if (sess.codexThreadId) liveRecord.codexThreadId = sess.codexThreadId;
      if (sess.reasoningEffort !== undefined && liveRecord.backend === 'codex') {
        liveRecord.reasoningEffort = sess.reasoningEffort;
      }
      if (sess.resumeCommand) liveRecord.resumeCommand = sess.resumeCommand;
      liveRecord.cwd = sess.cwd || liveRecord.cwd;
      liveRecord.phase = sess.phase || liveRecord.phase;
      liveRecord.step = sess.step ?? liveRecord.step;
      liveRecord.updatedAt = sess.updatedAt || now();
      liveRecord.durationMs = sess.durationMs ?? Math.max(0, liveRecord.updatedAt - startedAt);
      liveRecord.usage = normalizeUsage(sess.usage);
      liveRecord.requestedContextWindow = sess.requestedContextWindow;
      liveRecord.observedWindow = sess.observedWindow;
      if (sess.compactionUsage) liveRecord.compactionUsage = sess.compactionUsage;
      if (sess.warnings?.length) liveRecord.warnings = sess.warnings;
      if (sess.contextWindow) {
        liveRecord.contextWindow = normalizeContextWindow(sess.contextWindow, liveRecord.model);
      }
      liveRecord.speedTps = normalizeSpeedTps(sess.speedTps);
      liveRecord.touchedFiles = Array.isArray(sess.touchedFiles) ? sess.touchedFiles : liveRecord.touchedFiles;
      liveRecord.totalAdded = Number(sess.totalAdded) || 0;
      liveRecord.totalRemoved = Number(sess.totalRemoved) || 0;
      if (sess.status === 'running') {
        upsertLiveActive(liveRecord);
      }
    };

    const handleProgress = evt => {
      const ts = now();
      liveRecord.phase = evt?.phase || liveRecord.phase;
      if (Number.isInteger(evt?.step)) liveRecord.step = evt.step;
      liveRecord.updatedAt = ts;
      if (!TERMINAL_WORKER_STATUSES.has(liveRecord.phase)) upsertLiveActive(liveRecord);
      if (!isAsync && typeof onProgress === 'function') {
        try { onProgress({ ...evt, contextWindow: liveRecord.contextWindow, runId, sessionId: currentSessionId }); } catch {}
      }
    };

    const initialResponse = {
      ok: true,
      async: true,
      backend,
      runId,
      sessionId: currentSessionId,
      ...(isCodex ? {
        codexSource: liveRecord.codexSource || '',
        codexThreadId: liveRecord.codexThreadId || '',
        reasoningEffort: liveRecord.reasoningEffort || '',
        resumeCommand: liveRecord.resumeCommand || ''
      } : {}),
      target: parsedTarget.canonical,
      providerName,
      model,
      permission: effectivePermission,
      effectivePermission,
      permissionClamped,
      role,
      cwd: resolvedCwd,
      maxSteps: stepLimit,
      timeoutMs,
      startedAt,
      status: 'running',
      phase: 'starting',
      ...context.fields(),
      contextWindow: liveRecord.contextWindow
    };

    const executeTurn = async () => {
      try {
        if (controller.signal.aborted) throw getSignalInterruption(controller.signal);
        const result = isCodex
          ? await runCodexWorker({
              target: parsedTarget.canonical,
              parsedTarget,
              prompt,
              role,
              cwd: resolvedCwd,
              cwdConfirmed: liveRecord.cwdConfirmed,
              permission: effectivePermission,
              reasoningEffort,
              contextWindow,
              resolvedCodex,
              timeoutMs,
              sessionId: currentSessionId,
              runId,
              resumeSession,
              dataDir,
              listCodexModelsFn,
              runCodexExecFn,
              home,
              env,
              now,
              signal: controller.signal,
              onProgress: handleProgress,
              onSessionUpdate: syncFromSession
            })
          : await runDirectWorker({
              target: parsedTarget.canonical,
              prompt,
              role,
              cwd: resolvedCwd,
              cwdConfirmed: liveRecord.cwdConfirmed,
              permission: effectivePermission,
              maxSteps: stepLimit,
              timeoutMs,
              enableProviderWebSearch,
              sessionId: currentSessionId,
              runId,
              resumeSession,
              dataDir,
              contextWindow,
              maxTokens,
              resolvedProvider,
              summarizeFn,
              providerStore: store,
              completeAgentTurnFn,
              completeTextFn,
              fetcher,
              home,
              env,
              now,
              signal: controller.signal,
              onProgress: handleProgress,
              onSessionUpdate: syncFromSession
            });

        // 后端已经提交终态后，后续的取消不能再改写会话。
        if (!sessionFinalWritten && controller.signal.aborted) throw getSignalInterruption(controller.signal);
        const finishedAt = now();
        liveRecord.backend = result.backend || liveRecord.backend;
        liveRecord.providerName = result.providerName || liveRecord.providerName;
        liveRecord.model = result.model || liveRecord.model;
        if (result.codexSource) liveRecord.codexSource = result.codexSource;
        if (result.codexThreadId) liveRecord.codexThreadId = result.codexThreadId;
        if (result.reasoningEffort !== undefined && liveRecord.backend === 'codex') {
          liveRecord.reasoningEffort = result.reasoningEffort;
        }
        if (result.resumeCommand) liveRecord.resumeCommand = result.resumeCommand;
        liveRecord.cwd = result.cwd || liveRecord.cwd;
        liveRecord.status = 'completed';
        liveRecord.phase = 'completed';
        liveRecord.step = result.steps;
        liveRecord.finishedAt = finishedAt;
        liveRecord.updatedAt = finishedAt;
        liveRecord.durationMs = result.durationMs;
        liveRecord.usage = normalizeUsage(result.usage);
        liveRecord.contextWindow = normalizeContextWindow(result.contextWindow, liveRecord.model);
        liveRecord.speedTps = normalizeSpeedTps(result.speedTps);
        liveRecord.touchedFiles = result.touchedFiles;
        liveRecord.totalAdded = result.totalAdded;
        liveRecord.totalRemoved = result.totalRemoved;
        liveRecord.summary = truncateText(result.text || '', 400);
        liveRecord.truncatedByMaxSteps = Boolean(result.truncatedByMaxSteps);
        recordSuccess(parsedTarget.canonical, result.durationMs);

        return {
          ok: true,
          backend: liveRecord.backend,
          runId,
          sessionId: result.sessionId,
          ...(isCodex ? {
            codexSource: liveRecord.codexSource || '',
            codexThreadId: liveRecord.codexThreadId || '',
            reasoningEffort: liveRecord.reasoningEffort || '',
            resumeCommand: liveRecord.resumeCommand || ''
          } : {}),
          target: parsedTarget.canonical,
          providerName: liveRecord.providerName,
          model: liveRecord.model,
          permission: effectivePermission,
          effectivePermission,
          permissionClamped,
          role,
          cwd: result.cwd,
          text: result.text,
          touchedFiles: result.touchedFiles,
          totalAdded: result.totalAdded,
          totalRemoved: result.totalRemoved,
          usage: normalizeUsage(result.usage),
          contextWindow: liveRecord.contextWindow,
          requestedContextWindow: liveRecord.requestedContextWindow,
          observedWindow: liveRecord.observedWindow,
          ...(liveRecord.compactionUsage ? { compactionUsage: liveRecord.compactionUsage } : {}),
          ...(liveRecord.warnings?.length ? { warnings: liveRecord.warnings } : {}),
          speedTps: liveRecord.speedTps,
          steps: result.steps,
          maxSteps: stepLimit,
          truncatedByMaxSteps: liveRecord.truncatedByMaxSteps,
          durationMs: result.durationMs,
          updatedAt: finishedAt,
          status: 'completed'
        };
      } catch (err) {
        const finishedAt = now();
        const failure = !sessionFinalWritten && controller.signal.aborted ? getSignalInterruption(controller.signal) : err;
        const isAbort = isAbortError(failure);
        const status = isAbort ? 'aborted' : (isTimeoutError(failure) ? 'timeout' : 'failed');
        liveRecord.status = status;
        liveRecord.phase = isAbort ? 'aborted' : 'failed';
        liveRecord.finishedAt = finishedAt;
        liveRecord.updatedAt = finishedAt;
        liveRecord.durationMs = Math.max(0, finishedAt - startedAt);
        liveRecord.error = failure?.message || String(failure);
        liveRecord.errorCode = workerErrorCode(status, failure);
        liveRecord.summary = '';
        delete liveRecord.truncatedByMaxSteps;

        const stored = readSessionRecord(dataDir, currentSessionId) || resumeSession;
        const turns = Array.isArray(stored?.turns) ? [...stored.turns] : [];
        const lastTurn = turns.at(-1);
        const matchingTurn = lastTurn?.runId === runId;
        // 后端初始化可能在创建当前轮前失败，兜底写入须保留历史轮次及已修复的工具消息。
        if (!sessionFinalWritten && (!matchingTurn || stored.status !== status || stored.errorCode !== liveRecord.errorCode
            || stored.error !== liveRecord.error || stored.cwdConfirmed !== liveRecord.cwdConfirmed)) {
          const turn = matchingTurn ? lastTurn : {
            id: generateSessionId('turn'), runId, maxSteps: stepLimit, prompt, startedAt, steps: [], finalText: ''
          };
          const terminalTurn = {
            ...turn,
            ...(isCodex ? { truncatedByMaxSteps: false } : {}),
            status,
            errorCode: liveRecord.errorCode,
            error: liveRecord.error,
            finishedAt,
            durationMs: Math.max(0, finishedAt - turn.startedAt)
          };
          if (matchingTurn) turns[turns.length - 1] = terminalTurn;
          else turns.push(terminalTurn);
          writeSessionRecord(dataDir, currentSessionId, {
            ...stored,
            ...liveRecord,
            version: 2,
            truncatedByMaxSteps: false,
            durationMs: turns.reduce((sum, item) => sum + (Number(item.durationMs) || 0), 0),
            turns
          });
        }
        if (!isAbort) recordFailure(parsedTarget.canonical, failure, failure?.status);

        return {
          ok: false,
          backend: liveRecord.backend,
          runId,
          sessionId: currentSessionId,
          ...(isCodex ? {
            codexSource: liveRecord.codexSource || '',
            codexThreadId: liveRecord.codexThreadId || '',
            reasoningEffort: liveRecord.reasoningEffort || '',
            resumeCommand: liveRecord.resumeCommand || ''
          } : {}),
          target: parsedTarget.canonical,
          providerName: liveRecord.providerName,
          model: liveRecord.model,
          permission: effectivePermission,
          effectivePermission,
          permissionClamped,
          role,
          cwd: liveRecord.cwd,
          text: '',
          touchedFiles: liveRecord.touchedFiles,
          totalAdded: liveRecord.totalAdded,
          totalRemoved: liveRecord.totalRemoved,
          usage: liveRecord.usage,
          contextWindow: liveRecord.contextWindow,
          requestedContextWindow: liveRecord.requestedContextWindow,
          observedWindow: liveRecord.observedWindow,
          ...(liveRecord.compactionUsage ? { compactionUsage: liveRecord.compactionUsage } : {}),
          ...(liveRecord.warnings?.length ? { warnings: liveRecord.warnings } : {}),
          speedTps: liveRecord.speedTps,
          steps: liveRecord.step,
          maxSteps: stepLimit,
          durationMs: liveRecord.durationMs,
          updatedAt: finishedAt,
          status,
          errorCode: liveRecord.errorCode,
          code: isAbort ? 'ABORT_ERR' : liveRecord.errorCode,
          error: liveRecord.error
        };
      }
    };
    const execute = async () => {
      try {
        const payload = await executeTurn();
        if (sessionFileExists(currentSessionId)) cacheCompletedResult(payload);
        await finalizeLiveRecord(liveRecord);
        return payload;
      } finally {
        clearInterval(pollTimer);
        if (signal) signal.removeEventListener('abort', onParentAbort);
        for (const id of abortCheckIds) {
          if (activeControllers.get(id) === controller) {
            activeControllers.delete(id);
          }
        }
        activeRuns.delete(runId);
        cleanupAbortMarkers([runId]);
        for (const onDone of waiters) onDone(currentSessionId, runId);
      }
    };
    // 先同步注册占位，释放锁后再调用后端，避免后端回调重入锁。
    let start;
    const promise = new Promise(resolveRun => { start = () => resolveRun(execute()); });
    activeRuns.set(runId, promise);
    void promise.catch(() => {});

    return { initialResponse, promise, start };
  }

  async function workerModelSetup(parsed, signal, timeoutMs, workspaceRoot) {
    try {
      return await runWithWorkerBudget(async (_options, { signal: setupSignal }) => parsed.kind === 'codex'
        ? { resolvedCodex: await listCodexModelsFn({ home, env, signal: setupSignal, workspaceRoot }) }
        : { resolvedProvider: await awaitWorkerSetup(() => resolveProviderModel(store, parsed.canonical), setupSignal) },
      { signal, timeoutMs, now }, 'Worker setup');
    } catch (err) {
      return { error: { ok: false, code: isAbortError(err) ? 'ABORTED' : err.code || 'worker-failed', error: err.message } };
    }
  }

  async function runWorker({
    target = '',
    prompt,
    role = 'External Worker',
    cwd,
    permission,
    reasoningEffort = '',
    contextWindow,
    maxTokens,
    sessionId = '',
    maxSteps = DEFAULT_MAX_STEPS,
    timeoutMs,
    async: asyncMode = false,
    enableProviderWebSearch = true,
    signal,
    onProgress,
    requireExplicitCwdAt,
    ignoreDisabled = false
  } = {}) {
    const parsedWindow = parseContextWindowInput(contextWindow);
    if (parsedWindow.ok === false) return parsedWindow;
    const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (cleanSessionId) {
      return await continueWorker({
        sessionId: cleanSessionId,
        prompt,
        cwd,
        permission,
        reasoningEffort,
        contextWindow,
        maxTokens,
        maxSteps,
        timeoutMs,
        async: asyncMode,
        enableProviderWebSearch,
        signal,
        onProgress,
        requireExplicitCwdAt,
        ignoreDisabled
      });
    }

    const settings = readExternalSubagentSettings(dataDir);
    if (!ignoreDisabled && !isFeatureEnabled(settings)) {
      return makeDisabledResponse();
    }

    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, code: 'prompt-required', error: 'Prompt must be a non-empty string' };
    }

    let parsedTarget;
    try {
      parsedTarget = resolveTargetOrDefault(target, settings);
    } catch (err) {
      return { ok: false, code: err.code || 'invalid-target', error: err.message };
    }

    // CRITICAL: never allow escalating above the user's configured externalPermission
    const effectivePermission = resolveEffectivePermission(permission, settings.externalPermission);
    const requestedNormalized = Object.hasOwn(PERMISSION_RANK, permission) ? permission : null;
    const permissionClamped = Boolean(
      requestedNormalized && PERMISSION_RANK[requestedNormalized] > PERMISSION_RANK[effectivePermission]
    );

    const effectiveReasoningEffort = parsedTarget.kind === 'codex'
      ? ((typeof reasoningEffort === 'string' && reasoningEffort.trim()) ? reasoningEffort.trim() : settings.externalCodexEffort)
      : '';
    if (effectiveReasoningEffort && !isValidReasoningEffort(effectiveReasoningEffort)) {
      return { ok: false, code: 'invalid-reasoning-effort', error: `Invalid reasoning effort: ${effectiveReasoningEffort}` };
    }

    const isAsync = asyncMode === true;
    const effectiveTimeoutMs = normalizeWorkerTimeout(timeoutMs, isAsync ? DEFAULT_ASYNC_TIMEOUT_MS : DEFAULT_SYNC_TIMEOUT_MS);
    const explicitCwd = typeof cwd === 'string' ? cwd.trim() : '';

    const setupStarted = now();
    // Only a numeric Codex override needs the catalog before reserving a run.
    const setup = parsedTarget.kind === 'codex' && parsedWindow.mode !== 'override'
      ? {} : await workerModelSetup(parsedTarget, signal, effectiveTimeoutMs, explicitCwd || process.cwd());
    if (setup.error) return setup.error;
    const launched = prepareTrackedWorker({
      ...setup,
      contextWindow,
      maxTokens,
      parsedTarget,
      prompt,
      role: typeof role === 'string' && role.trim() ? role.trim().slice(0, 80) : 'External Worker',
      cwd: explicitCwd || process.cwd(),
      explicitCwd: Boolean(explicitCwd),
      requireExplicitCwdAt,
      effectivePermission,
      permissionClamped,
      reasoningEffort: effectiveReasoningEffort,
      maxSteps,
      timeoutMs: effectiveTimeoutMs > 0 ? Math.max(1, effectiveTimeoutMs - (now() - setupStarted)) : effectiveTimeoutMs,
      enableProviderWebSearch,
      signal,
      onProgress,
      isAsync
    });

    if (launched.error) return launched.error;
    launched.start();
    if (isAsync) {
      return launched.initialResponse;
    }
    return await launched.promise;
  }

  async function continueWorker({
    sessionId,
    prompt,
    cwd,
    permission,
    reasoningEffort = '',
    contextWindow,
    maxTokens,
    maxSteps = DEFAULT_MAX_STEPS,
    timeoutMs,
    async: asyncMode = false,
    enableProviderWebSearch = true,
    signal,
    onProgress,
    requireExplicitCwdAt,
    ignoreDisabled = false
  } = {}) {
    const settings = readExternalSubagentSettings(dataDir);
    if (!ignoreDisabled && !isFeatureEnabled(settings)) {
      return makeDisabledResponse();
    }

    if (!isValidSessionId(sessionId)) {
      return { ok: false, code: 'invalid-session-id', error: 'Invalid sessionId format' };
    }
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, code: 'prompt-required', error: 'Prompt must be a non-empty string' };
    }

    const cleanId = sessionId.trim();
    const isAsync = asyncMode === true;
    const effectiveTimeoutMs = normalizeWorkerTimeout(timeoutMs, isAsync ? DEFAULT_ASYNC_TIMEOUT_MS : DEFAULT_SYNC_TIMEOUT_MS);
    const parsedWindow = parseContextWindowInput(contextWindow);
    if (parsedWindow.ok === false) return parsedWindow;
    const saved = readSessionRecord(dataDir, cleanId);
    const savedTarget = parseExternalTarget(saved?.target);
    const setupCwd = (typeof cwd === 'string' && cwd.trim()) || (typeof saved?.cwd === 'string' && saved.cwd.trim()) || process.cwd();
    const setupStarted = now();
    const needsCodexCatalog = savedTarget.kind === 'codex' && requestedWindow(contextWindow, saved) !== null;
    const setup = savedTarget.kind === 'api' || needsCodexCatalog
      ? await workerModelSetup(savedTarget, signal, effectiveTimeoutMs, setupCwd) : {};
    if (setup.error) return setup.error;
    const launched = withLiveStatusLock(dataDir, () => {
      const snap = readLiveStatusSnapshot(dataDir);
      if (sessionIsActive(snap, cleanId)) {
        return { error: { ok: false, code: 'session-busy', error: `Session ${cleanId} is currently running` } };
      }

      // 先确认终态，再读取最新会话，避免用发布前的旧历史续跑。
      const session = readSessionRecord(dataDir, cleanId);
      if (!session) {
        return { error: { ok: false, code: 'session-not-found', error: `External worker session not found: ${cleanId}` } };
      }

      const parsedTarget = parseExternalTarget(session.target);
      if (parsedTarget.kind !== 'api' && parsedTarget.kind !== 'codex') {
        return { error: { ok: false, code: 'invalid-target', error: `Persisted session has invalid target: ${session.target}` } };
      }

      // 续跑仍受当前设置的权限上限约束。
      const requestedPerm = (permission !== undefined && permission !== null && permission !== '')
        ? permission
        : (session.permission || session.effectivePermission);
      const effectivePermission = resolveEffectivePermission(requestedPerm, settings.externalPermission);
      const requestedNormalized = Object.hasOwn(PERMISSION_RANK, requestedPerm) ? requestedPerm : null;
      const permissionClamped = Boolean(
        requestedNormalized && PERMISSION_RANK[requestedNormalized] > PERMISSION_RANK[effectivePermission]
      );

      const explicitOverrideCwd = typeof cwd === 'string' ? cwd.trim() : '';
      const savedCwd = typeof session.cwd === 'string' ? session.cwd.trim() : '';
      const selectedCwd = explicitOverrideCwd || savedCwd;
      // 仅当本次显式传入目录，或会话持久化记录明确标注过已确认目录时，才视为显式确认过写入位置
      const cwdConfirmed = Boolean(explicitOverrideCwd) || session.cwdConfirmed === true;

      const effectiveReasoningEffort = (session.backend === 'codex' || parsedTarget.kind === 'codex')
        ? ((typeof reasoningEffort === 'string' && reasoningEffort.trim())
          ? reasoningEffort.trim()
          : (session.reasoningEffort || settings.externalCodexEffort || ''))
        : '';
      if (effectiveReasoningEffort && !isValidReasoningEffort(effectiveReasoningEffort)) {
        return { error: { ok: false, code: 'invalid-reasoning-effort', error: `Invalid reasoning effort: ${effectiveReasoningEffort}` } };
      }

      return prepareTrackedWorker({
        ...(session.target === saved?.target && (selectedCwd || process.cwd()) === setupCwd ? setup : {}),
        contextWindow,
        maxTokens,
        parsedTarget,
        prompt,
        role: session.role || 'External Worker',
        cwd: selectedCwd || process.cwd(),
        explicitCwd: cwdConfirmed,
        requireExplicitCwdAt,
        effectivePermission,
        permissionClamped,
        reasoningEffort: effectiveReasoningEffort,
        maxSteps,
        timeoutMs: effectiveTimeoutMs > 0 ? Math.max(1, effectiveTimeoutMs - (now() - setupStarted)) : effectiveTimeoutMs,
        enableProviderWebSearch,
        signal,
        onProgress,
        isAsync,
        resumeSession: { ...session, sessionId: cleanId }
      }, snap);
    });

    if (launched.error) return launched.error;
    launched.start();
    if (isAsync) {
      return launched.initialResponse;
    }
    return await launched.promise;
  }

  async function startWorker(opts = {}) {
    return await runWorker({ ...opts, async: true });
  }

  async function sendMessage(opts = {}) {
    const cleanId = typeof opts?.sessionId === 'string' ? opts.sessionId.trim() : '';
    if (cleanId) {
      return await continueWorker(opts);
    }
    return await runWorker(opts);
  }

  const hasLocalController = entry => activeControllers.has(entry.sessionId) || activeControllers.has(entry.runId);
  const workerRecordKey = entry => entry.runId || entry.sessionId;

  function reconcileWorkerOverview(snap, confirmedStale) {
    const active = [];
    const recovered = [];
    for (const entry of snap.active) {
      const terminal = readPublishedFinal(entry);
      if (terminal) recovered.push(terminal);
      else if (!hasLocalController(entry) && probePid(entry.pid) === 'dead') {
        const stale = { ...entry, status: 'stale', phase: 'stale' };
        confirmedStale?.add(stale);
        recovered.push(stale);
      } else active.push(entry);
    }
    const seen = new Set(active.map(workerRecordKey));
    const recent = [...recovered, ...snap.recent.filter(entry => sessionFileExists(entry.sessionId))].filter(entry => {
      const key = workerRecordKey(entry);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    return { ...snap, active, recent };
  }

  function readWorkerOverview() {
    return reconcileWorkerOverview(readLiveStatusSnapshot(dataDir, { bestEffort: true }));
  }

  function getWorkerStatus({ sessionId } = {}) {
    const { updatedAt, active, recent } = readWorkerOverview();
    if (sessionId) {
      const worker = resolveSingleWorkerStatus(String(sessionId).trim(), { active, recent });
      if (!worker.found) return { ok: false, found: false, code: worker.code, error: worker.error };
      return { ok: true, found: true, worker, active, recent };
    }
    return { ok: true, updatedAt, active, recent };
  }

  function getSessionDetail({ sessionId } = {}) {
    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!isValidSessionId(cleanId)) {
      return { ok: false, code: 'invalid-session-id', error: 'Invalid sessionId format' };
    }
    const raw = readSessionRecord(dataDir, cleanId);
    if (!raw) {
      return { ok: false, code: 'session-not-found', error: `Worker session not found: ${cleanId}` };
    }
    const session = buildNormalizedSessionDetail(raw);
    const { active, recent } = readWorkerOverview();
    const authoritative = active.find(entry => entry.sessionId === cleanId) || recent.find(entry => entry.sessionId === cleanId);
    if (authoritative?.status === 'stale') {
      const staleRunId = authoritative.runId;
      if (!session.runId || session.runId === staleRunId) {
        session.status = session.phase = 'stale';
      }
      session.turns = session.turns.map(turn => staleRunId && turn.runId === staleRunId && turn.status === 'running'
        ? { ...turn, status: 'stale' } : turn);
    }
    return { ok: true, session };
  }

  function clearRecentWorkers() {
    return withSessionMutation(() => {
      let snap;
      try {
        snap = readLiveStatusSnapshot(dataDir, { requireSnapshotForRecords: true });
      } catch {
        return { ok: false, code: 'corrupt-live-status', error: 'Could not read a valid live-status.json; no records were cleared.' };
      }
      const confirmedStale = new Set();
      const { active, recent } = reconcileWorkerOverview(snap, confirmedStale);
      const activeIds = new Set(active.map(r => r.sessionId));
      const confirmed = recent.filter(record => FINAL_WORKER_STATUSES.has(record.status) || confirmedStale.has(record));
      const cleared = new Set(confirmed);
      const protectedIds = new Set(recent.filter(record => !cleared.has(record)).map(record => record.sessionId));
      const deletable = new Set();
      for (const record of confirmed) {
        const { sessionId: id } = record;
        if (activeIds.has(id) || protectedIds.has(id) || hasLocalController(record)) continue;
        const disk = readSessionRecord(dataDir, id);
        const latest = readWorkerStatusRecord(dataDir, id);
        if (latest && !FINAL_WORKER_STATUSES.has(latest.status) &&
            !(confirmedStale.has(record) && latest.runId && latest.runId === record.runId)) continue;
        if (latest?.runId && latest.runId !== record.runId &&
            (Number(latest.updatedAt) || 0) > (Number(record.updatedAt) || 0)) continue;
        // A terminal entry for an older run does not establish that the current run is terminal.
        if (existsSync(sessionFilePath(dataDir, id)) && (!disk || disk.sessionId !== id
            || (disk.runId && disk.runId !== record.runId)
            || (!FINAL_WORKER_STATUSES.has(disk.status) && !confirmedStale.has(record)))) continue;
        deletable.add(id);
      }
      const remaining = recent.filter(record => !cleared.has(record));
      const clearedCount = confirmed.length;
      writeLiveStatusSnapshot(dataDir, { ...snap, active, recent: remaining });
      removeCompletedResults(id => deletable.has(id));

      let deletedFiles = 0;
      for (const id of deletable) {
        try {
          unlinkSync(sessionFilePath(dataDir, id));
          deletedFiles += 1;
        } catch {}
        removeWorkerStatusRecords(dataDir, id);
      }

      return {
        ok: true,
        clearedCount,
        deletedFiles,
        active,
        recent: remaining
      };
    });
  }

  function deleteSession({ sessionId } = {}) {
    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!isValidSessionId(cleanId)) {
      return { ok: false, code: 'invalid-session-id', error: 'Invalid sessionId format' };
    }

    return withSessionMutation(() => {
      const snap = readLiveStatusSnapshot(dataDir);
      if (sessionIsActive(snap, cleanId)) {
        return { ok: false, code: 'session-active', error: `Cannot delete running session: ${cleanId}` };
      }

      const nextActive = snap.active.filter(r => r.sessionId !== cleanId);
      const nextRecent = snap.recent.filter(r => r.sessionId !== cleanId);
      const removedFromLive = nextActive.length !== snap.active.length || nextRecent.length !== snap.recent.length;
      if (removedFromLive) {
        writeLiveStatusSnapshot(dataDir, {
          ...snap,
          active: nextActive,
          recent: nextRecent
        });
      }

      let removedFile = false;
      const fp = sessionFilePath(dataDir, cleanId);
      // 先移除权威会话，再清理派生索引，持锁期间不允许迟到的发布重建目录。
      try {
        unlinkSync(fp);
        removedFile = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      const removedStatus = removeWorkerStatusRecords(dataDir, cleanId);
      const removedFromCache = removeCompletedResults(id => id === cleanId);
      return {
        ok: true,
        sessionId: cleanId,
        deleted: removedFromLive || removedFile || removedStatus || removedFromCache,
        active: nextActive,
        recent: nextRecent
      };
    });
  }

  function abortWorker({ sessionId } = {}) {
    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!isValidSessionId(cleanId)) {
      return { ok: false, code: 'invalid-session-id', error: 'Invalid sessionId format' };
    }

    let inProcess = false;
    const controller = activeControllers.get(cleanId);
    if (controller) {
      inProcess = true;
      controller.abort(createAbortError('Aborted by user'));
    }

    const markerDir = join(dataDir, 'external-workers', 'abort');
    mkdirSync(markerDir, { recursive: true, mode: 0o700 });
    atomicWriteJson(abortMarkerPath(dataDir, cleanId), {
      sessionId: cleanId,
      abortedAt: now(),
      byPid: process.pid
    }, { mode: 0o600, dirMode: 0o700 });

    return { ok: true, sessionId: cleanId, signaled: true, inProcess };
  }

  function markSessionError({ sessionId, error = 'Subagent execution failed' } = {}) {
    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!isValidSessionId(cleanId)) return { ok: false, code: 'invalid-session-id' };
    const ts = now();
    const errText = truncateText(error || 'Subagent execution failed', 500);
    return withSessionMutation(() => {
      const snap = readLiveStatusSnapshot(dataDir);
      const existing = snap.active.find(r => r.sessionId === cleanId);
      const raw = readSessionRecord(dataDir, cleanId);
      // 兜底标记不得撤销仍在运行的其他任务的占位。
      if (sessionIsActive(snap, cleanId, raw)) {
        return { ok: false, code: 'session-active', error: `Cannot mark running session: ${cleanId}` };
      }
      if (existing && readPublishedFinal(existing, raw)) {
        return { ok: true, sessionId: cleanId };
      }
      if ((!raw && existing) || (raw?.status === 'running' && (!existing?.runId || !raw.runId || existing.runId === raw.runId))) {
        const failure = { status: 'failed', finishedAt: ts, error: errText, errorCode: 'worker-failed' };
        const session = raw || { ...existing, version: 2, turns: [] };
        Object.assign(session, failure, { phase: 'failed', updatedAt: ts });
        const turn = Array.isArray(session.turns) ? session.turns.at(-1) : null;
        if (turn && turn.runId === session.runId) Object.assign(turn, failure);
        writeSessionRecord(dataDir, cleanId, session);
      }
      if (existing) {
        const final = {
          ...existing,
          status: 'failed',
          phase: 'failed',
          finishedAt: ts,
          updatedAt: ts,
          error: errText,
          errorCode: 'worker-failed'
        };
        writeRunStatusFiles(final);
        writeLiveFinal(snap, final);
      }
      return { ok: true, sessionId: cleanId };
    });
  }

  function resolveSingleWorkerStatus(cleanId, { active, recent, includeResult = true }) {
    const runSessionId = sessionIdFromRunId(cleanId);
    const matches = r => r.runId === cleanId || (!runSessionId && r.sessionId === cleanId);
    const foundActive = active.find(matches);
    if (foundActive) {
      const isTerminal = TERMINAL_WORKER_STATUSES.has(foundActive.status);
      const elapsedMs = Number.isFinite(foundActive.startedAt) && foundActive.startedAt > 0
        ? Math.max(0, now() - foundActive.startedAt)
        : (Number(foundActive.durationMs) || 0);
      return { ...foundActive, found: true, running: !isTerminal, elapsedMs };
    }

    const notFound = () => ({
      sessionId: cleanId,
      found: false,
      running: false,
      status: 'not-found',
      code: 'session-not-found',
      error: `Worker session not found: ${cleanId}`
    });
    const cachedResult = (runSessionId ? completedByRunId.get(cleanId) : completedResults.get(cleanId))
      || completedByRunId.get(cleanId);
    const foundRecent = recent.find(matches);
    const lookupSessionId = runSessionId || foundRecent?.sessionId || cachedResult?.sessionId || cleanId;
    const byRun = lookupSessionId !== cleanId;
    if (!sessionFileExists(lookupSessionId)) {
      // 索引、快照或其他实例的缓存不能让已删除的会话重新可查。
      if (cachedResult) removeCompletedResults(id => id === lookupSessionId);
      return notFound();
    }
    const persisted = readSessionRecord(dataDir, lookupSessionId);
    const detail = persisted ? buildNormalizedSessionDetail(persisted) : null;
    const latestTurn = detail?.turns.at(-1);
    const latestRunId = currentSessionRunId(detail);
    const lookupRunId = byRun ? cleanId : (latestRunId || foundRecent?.runId);
    const published = readPublishedFinal({ sessionId: lookupSessionId, runId: lookupRunId }, persisted);
    if (!foundRecent && !published && !persisted) return notFound();

    const stale = foundRecent?.status === 'stale' && foundRecent.runId === lookupRunId ? foundRecent : null;
    const live = published || stale || ((!lookupRunId || foundRecent?.runId === lookupRunId) ? foundRecent : null);
    const runId = byRun ? cleanId : (live?.runId || latestRunId || cachedResult?.runId);
    const matchedTurn = runId
      ? (detail?.turns.find(t => t?.runId === runId) ?? (!latestRunId && live?.runId === runId ? latestTurn : undefined))
      : latestTurn;
    const cached = (!stale || published) && cachedResult?.runId === runId && (!live
      || (Number(cachedResult?.updatedAt) || 0) >= (Number(live.updatedAt) || 0)) ? cachedResult : null;
    if (byRun && !cached && !live && !matchedTurn) return notFound();

    // 会话级动态字段只能作为同一轮的兜底，不得从新一轮倒灌到旧 runId。
    const currentDetail = !runId || latestRunId === runId || (!latestRunId && live?.runId === runId) ? detail : null;
    const status = cached?.status || live?.status || matchedTurn?.status || currentDetail?.status || 'completed';
    const isTerminal = TERMINAL_WORKER_STATUSES.has(status);
    const text = status === 'completed' && includeResult
      ? (cached?.text ?? matchedTurn?.finalText ?? live?.summary ?? '')
      : '';
    const truncatedByMaxSteps = cached?.truncatedByMaxSteps ?? live?.truncatedByMaxSteps
      ?? matchedTurn?.truncatedByMaxSteps ?? currentDetail?.truncatedByMaxSteps;
    const errorCode = cached?.errorCode || live?.errorCode || matchedTurn?.errorCode
      || (!byRun && currentDetail?.errorCode) || '';
    const error = cached?.error || live?.error || matchedTurn?.error || (!byRun && currentDetail?.error) || '';
    const code = cached?.code || errorCode;
    const steps = cached?.steps ?? live?.step ?? matchedTurn?.steps?.length ?? currentDetail?.step ?? 0;
    const cwdConfirmed = live?.cwdConfirmed ?? currentDetail?.cwdConfirmed;
    const touchedFiles = cached?.touchedFiles || live?.touchedFiles || matchedTurn?.touchedFiles || currentDetail?.touchedFiles || [];
    return {
      found: true,
      running: !isTerminal,
      ok: cached ? Boolean(cached.ok) : status === 'completed',
      backend: cached?.backend || live?.backend || detail?.backend || 'api',
      ...(runId ? { runId } : {}),
      sessionId: lookupSessionId,
      ...(live?.pid ? { pid: live.pid } : {}),
      role: cached?.role || live?.role || detail?.role || 'External Worker',
      target: cached?.target || live?.target || detail?.target || '',
      providerName: cached?.providerName || live?.providerName || currentDetail?.providerName || '',
      model: cached?.model || live?.model || currentDetail?.model || '',
      ...(cached?.codexSource || live?.codexSource || currentDetail?.codexSource
        ? { codexSource: cached?.codexSource || live?.codexSource || currentDetail?.codexSource }
        : {}),
      ...(cached?.codexThreadId || live?.codexThreadId || currentDetail?.codexThreadId
        ? { codexThreadId: cached?.codexThreadId || live?.codexThreadId || currentDetail?.codexThreadId }
        : {}),
      ...(cached?.reasoningEffort || live?.reasoningEffort || currentDetail?.reasoningEffort
        ? { reasoningEffort: cached?.reasoningEffort || live?.reasoningEffort || currentDetail?.reasoningEffort }
        : {}),
      ...(cached?.resumeCommand || live?.resumeCommand || currentDetail?.resumeCommand
        ? { resumeCommand: cached?.resumeCommand || live?.resumeCommand || currentDetail?.resumeCommand }
        : {}),
      cwd: cached?.cwd || live?.cwd || currentDetail?.cwd || '',
      ...(cwdConfirmed !== undefined ? { cwdConfirmed } : {}),
      permission: cached?.permission || live?.permission || currentDetail?.permission || 'read-only',
      status,
      phase: live?.phase || matchedTurn?.status || currentDetail?.phase || status,
      step: steps,
      steps,
      maxSteps: cached?.maxSteps ?? live?.maxSteps ?? matchedTurn?.maxSteps ?? currentDetail?.maxSteps ?? DEFAULT_MAX_STEPS,
      startedAt: (byRun ? matchedTurn?.startedAt : live?.startedAt)
        ?? live?.startedAt ?? matchedTurn?.startedAt ?? currentDetail?.startedAt ?? 0,
      updatedAt: cached?.updatedAt ?? live?.updatedAt ?? matchedTurn?.finishedAt ?? currentDetail?.updatedAt ?? 0,
      finishedAt: live?.finishedAt ?? matchedTurn?.finishedAt ?? currentDetail?.finishedAt ?? null,
      durationMs: cached?.durationMs ?? live?.durationMs ?? matchedTurn?.durationMs ?? currentDetail?.durationMs ?? 0,
      usage: cached?.usage || live?.usage || matchedTurn?.usage || currentDetail?.usage || normalizeUsage(null),
      contextWindow: normalizeContextWindow(cached?.contextWindow || live?.contextWindow || matchedTurn?.contextWindow || currentDetail?.contextWindow, currentDetail?.model || live?.model),
      requestedContextWindow: (cached || live || matchedTurn || currentDetail)?.requestedContextWindow ?? null,
      observedWindow: (cached || live || matchedTurn || currentDetail)?.observedWindow ?? null,
      compactionUsage: (cached || live || matchedTurn || currentDetail)?.compactionUsage,
      warnings: (cached || live || matchedTurn || currentDetail)?.warnings,
      speedTps: cached?.speedTps ?? live?.speedTps ?? matchedTurn?.speedTps ?? currentDetail?.speedTps ?? null,
      touchedFiles,
      totalAdded: cached?.totalAdded ?? live?.totalAdded ?? currentDetail?.totalAdded ?? touchedFiles.reduce((n, f) => n + (Number(f?.added) || 0), 0),
      totalRemoved: cached?.totalRemoved ?? live?.totalRemoved ?? currentDetail?.totalRemoved ?? touchedFiles.reduce((n, f) => n + (Number(f?.removed) || 0), 0),
      summary: live?.summary ?? truncateText(text, 400),
      ...(truncatedByMaxSteps !== undefined ? { truncatedByMaxSteps } : {}),
      ...(includeResult ? { text } : {}),
      ...(code ? { code } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(error ? { error } : {})
    };
  }

  async function waitForWorkers({
    sessionId,
    sessionIds,
    waitMs = 0,
    waitFor = 'all',
    includeResult = true,
    signal,
    onProgress
  } = {}) {
    const requested = [];
    const seen = new Set();
    const pushId = raw => {
      if (typeof raw !== 'string') return;
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      requested.push(trimmed);
    };
    const hasBatchArg = sessionIds !== undefined;
    if (hasBatchArg) {
      if (!Array.isArray(sessionIds)) {
        return { ok: false, code: 'INVALID_SESSION_IDS', error: 'sessionIds must be an array' };
      }
      if (sessionIds.length + Number(sessionId !== undefined) > MAX_WORKER_STATUS_BATCH) {
        return { ok: false, code: 'TOO_MANY_SESSION_IDS', error: `At most ${MAX_WORKER_STATUS_BATCH} worker IDs may be queried` };
      }
      for (const item of sessionIds) pushId(item);
    }
    pushId(sessionId);

    if (!requested.length) {
      if (hasBatchArg) {
        return { ok: true, done: false, timedOut: false, missingSessionIds: [], workers: [] };
      }
      if (sessionId !== undefined) {
        return { ok: false, found: false, code: 'invalid-session-id', error: 'sessionId must be a non-empty string' };
      }
      const overview = getWorkerStatus();
      return {
        ...overview,
        done: overview.active.filter(r => !TERMINAL_WORKER_STATUSES.has(r.status)).length === 0,
        timedOut: false
      };
    }

    const singleQuery = !hasBatchArg && requested.length === 1;
    const normalizedWaitFor = waitFor === 'any' ? 'any' : 'all';
    const clampedWaitMs = Math.min(MAX_WAIT_MS, Math.max(0, Math.floor(Number(waitMs) || 0)));

    const inspectSnapshot = () => {
      const { active, recent } = readWorkerOverview();
      const workers = requested.map(id => resolveSingleWorkerStatus(id, { active, recent, includeResult }));
      const pendingSessionIds = [];
      const completedSessionIds = [];
      const failedSessionIds = [];
      const missingSessionIds = [];
      for (const w of workers) {
        if (!w.found) {
          missingSessionIds.push(w.sessionId);
        } else if (w.running) {
          pendingSessionIds.push(w.sessionId);
        } else if (w.status === 'completed') {
          completedSessionIds.push(w.sessionId);
        } else {
          failedSessionIds.push(w.sessionId);
        }
      }
      const done = pendingSessionIds.length === 0 && missingSessionIds.length < workers.length;
      const anyDone = completedSessionIds.length > 0 || failedSessionIds.length > 0;
      return {
        workers,
        pendingSessionIds,
        completedSessionIds,
        failedSessionIds,
        missingSessionIds,
        done,
        anyDone
      };
    };

    const formatResponse = (snapState, { timedOut = false, aborted = false } = {}) => {
      if (singleQuery && !snapState.workers[0].found) {
        return {
          ok: false,
          found: false,
          code: 'session-not-found',
          error: snapState.workers[0].error,
          done: true,
          timedOut: false,
          waitFor: normalizedWaitFor,
          pendingSessionIds: [],
          completedSessionIds: [],
          failedSessionIds: [],
          missingSessionIds: snapState.missingSessionIds,
          workers: snapState.workers
        };
      }
      return {
        ok: true,
        done: snapState.done,
        timedOut,
        ...(aborted ? { aborted: true } : {}),
        waitFor: normalizedWaitFor,
        pendingSessionIds: snapState.pendingSessionIds,
        completedSessionIds: snapState.completedSessionIds,
        failedSessionIds: snapState.failedSessionIds,
        ...(snapState.missingSessionIds.length ? { missingSessionIds: snapState.missingSessionIds } : {}),
        workers: snapState.workers,
        ...(singleQuery ? { found: true, worker: snapState.workers[0] } : {})
      };
    };

    let state = inspectSnapshot();
    const isSatisfied = s => (normalizedWaitFor === 'any' ? (s.anyDone || s.done) : s.done);
    if (clampedWaitMs <= 0 || isSatisfied(state) || signal?.aborted) {
      return formatResponse(state, { timedOut: false, aborted: Boolean(signal?.aborted) });
    }

    const deadline = now() + clampedWaitMs;
    let lastProgressAt = 0;
    let wake = null;
    const onDone = (sid, rid) => {
      if (seen.has(sid) || seen.has(rid)) wake?.();
    };
    waiters.add(onDone);
    try {
      while (!isSatisfied(state)) {
        if (signal?.aborted) {
          return formatResponse(state, { timedOut: false, aborted: true });
        }
        const remainingMs = deadline - now();
        if (remainingMs <= 0) {
          return formatResponse(state, { timedOut: true });
        }

        if (typeof onProgress === 'function' && (now() - lastProgressAt >= WAIT_PROGRESS_INTERVAL_MS)) {
          lastProgressAt = now();
          const doneCount = state.completedSessionIds.length + state.failedSessionIds.length;
          try {
            onProgress({
              phase: 'waiting',
              step: doneCount,
              maxSteps: requested.length,
              detail: `Waiting for ${state.pendingSessionIds.length}/${requested.length} worker(s)`
            });
          } catch {}
        }

        const sleepMs = Math.min(WAIT_POLL_INTERVAL_MS, remainingMs);
        await new Promise(resolveWait => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            wake = null;
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', finish);
            resolveWait();
          };
          wake = finish;
          // Waiting on a worker in another process may have no other local handles.
          const timer = setTimeout(finish, sleepMs);
          if (signal) {
            if (signal.aborted) {
              finish();
              return;
            }
            signal.addEventListener('abort', finish, { once: true });
          }
          // 再次检查防止注册监听前的瞬间刚好完成
          state = inspectSnapshot();
          if (isSatisfied(state)) finish();
        });

        state = inspectSnapshot();
      }
      return formatResponse(state, { timedOut: false });
    } finally {
      wake?.();
      waiters.delete(onDone);
    }
  }

  function abortAllActive(reason = 'MCP server shutting down') {
    if (!shutdownPromise) {
      shutdownPromise = Promise.allSettled(activeRuns.values());
      for (const controller of new Set(activeControllers.values())) {
        try {
          controller.abort(createAbortError(reason));
        } catch {}
      }
    }
    return shutdownPromise;
  }

  return {
    listWorkers,
    ask,
    runWorker,
    startWorker,
    continueWorker,
    sendMessage,
    getWorkerStatus,
    waitForWorkers,
    getSessionDetail,
    clearRecentWorkers,
    deleteSession,
    abortWorker,
    abortAllActive,
    markSessionError
  };
}
