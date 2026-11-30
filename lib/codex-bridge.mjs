import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { parseContextWindowInput } from './model-context.mjs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, win32 } from 'node:path';

export const CODEX_BINARY_CACHE_TTL_MS = 120_000;
export const CODEX_MODELS_CACHE_TTL_MS = 300_000;

// Allow for PowerShell Job host startup on loaded Windows runners.
const WINDOWS_PROBE_STARTUP_ALLOWANCE_MS = process.platform === 'win32' ? 6_000 : 0;
const CODEX_PROBE_TIMEOUT_MS = 2_000 + WINDOWS_PROBE_STARTUP_ALLOWANCE_MS;
const CODEX_APPX_TIMEOUT_MS = 3_000 + WINDOWS_PROBE_STARTUP_ALLOWANCE_MS;
const CODEX_APP_SERVER_TIMEOUT_MS = 5_000 + WINDOWS_PROBE_STARTUP_ALLOWANCE_MS;
const CODEX_DEBUG_MODELS_TIMEOUT_MS = 2_500 + WINDOWS_PROBE_STARTUP_ALLOWANCE_MS;
const CODEX_CONFIG_WAIT_GRACE_MS = 400;
const CODEX_SHUTDOWN_GRACE_MS = 300;
const PROCESS_KILL_GRACE_MS = 500;
const PROCESS_PIPE_GRACE_MS = 500;
const MAX_PROBE_BYTES = 512 * 1024;
const MAX_DEBUG_MODELS_BYTES = 32 * 1024 * 1024;
const MAX_TOOL_OUTPUT_PREVIEW_CHARS = 12 * 1024;
const MAX_THINKING_CHARS = 24 * 1024;
const MAX_STEP_TEXT_CHARS = 64 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SAFE_REASONING_EFFORT_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/;
const SEMVER_RE = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/;

const binaryCache = new Map();
const modelsCache = new Map();

export function clearCodexCaches() {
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
  if (reason instanceof Error && reason.code === 'ABORT_ERR') return reason;
  const message = reason instanceof Error ? reason.message : reason;
  const err = new Error(typeof message === 'string' && message ? message : 'Operation aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function truncateText(value, maxChars) {
  const str = typeof value === 'string' ? value : String(value ?? '');
  if (str.length <= maxChars) return str;
  return str.slice(0, maxChars);
}

export function isValidCodexModel(model) {
  if (typeof model !== 'string') return false;
  const trimmed = model.trim();
  return Boolean(trimmed)
    && trimmed.length <= 200
    && !trimmed.startsWith('-')
    && !CONTROL_CHARS_RE.test(trimmed);
}

export function isValidReasoningEffort(effort) {
  if (typeof effort !== 'string') return false;
  return SAFE_REASONING_EFFORT_RE.test(effort.trim());
}

export function isValidCodexSessionId(sessionId) {
  if (typeof sessionId !== 'string') return false;
  return SAFE_CODEX_SESSION_ID_RE.test(sessionId.trim());
}

export function buildCodexChildEnv(baseEnv = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    const upper = key.toUpperCase();
    if (upper === 'CODEX_THREAD_ID' || upper === 'CODEX_SESSION_ID') continue;
    out[key] = String(value);
  }
  out.NO_COLOR = '1';
  return out;
}

function resolveCodexHome({ home = homedir(), env = process.env } = {}) {
  const fromEnv = typeof env?.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  return fromEnv || join(home, '.codex');
}

function buildCacheKey({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  const pathVal = platform === 'win32' ? windowsDiscoveryPath(env) : (env?.PATH || env?.Path || '');
  const pathExt = platform === 'win32' ? windowsDiscoveryPathExt(env) : '';
  const localAppData = env?.LOCALAPPDATA || '';
  const codexHome = env?.CODEX_HOME || '';
  return [platform, home, codexHome, localAppData, pathVal, pathExt].join('\0');
}

function isDesktopBundlePath(binPath) {
  const normalized = String(binPath || '').replaceAll('\\', '/').toLowerCase();
  return normalized.includes('openai.codex')
    || normalized.includes('/programs/codex/resources/')
    || normalized.includes('/codex.app/contents/resources/');
}

function safeExists(existsFn, targetPath) {
  if (!targetPath) return false;
  try {
    return Boolean(existsFn(targetPath));
  } catch {
    return false;
  }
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

function checkProbeSignal(signal) {
  if (!signal?.aborted) return;
  if (signal.reason?.code === 'TIMEOUT') throw signal.reason;
  throw createAbortError(signal.reason);
}

function runProbeProcess(cmd, args, { env, cwd, workspaceRoot, timeoutMs, spawnFn, signal, exactExecutable }, attach) {
  return new Promise((resolvePromise, rejectPromise) => {
    checkProbeSignal(signal);
    let settled = false;
    let timer;
    let cleanup;
    const finish = (code, error = '', timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { checkProbeSignal(signal); } catch (err) { rejectPromise(err); return; }
      const exitCode = typeof code === 'number' ? code : -1;
      resolvePromise({ ok: !error && !timedOut && exitCode === 0, exitCode, timedOut, error });
    };

    let child, terminateTree;
    try {
      ({ child, terminate: terminateTree } = spawnManagedProcess(cmd, args, {
        ...(cwd ? { cwd } : {}), ...(exactExecutable ? { exactExecutable } : {}),
        workspaceRoot, env, stdio: ['pipe', 'pipe', 'pipe']
      }, spawnFn));
    } catch (err) {
      finish(-1, err?.message || String(err));
      return;
    }

    const stop = (error = '', timedOut = false) => {
      if (settled || cleanup) return;
      clearTimeout(timer);
      // 即使根进程已退出，也要关闭 Job 或终止进程组，再有界地等待管道关闭。
      cleanup = terminateTree().then(
        code => finish(code, error, timedOut),
        err => finish(-1, error || err?.message || String(err), timedOut)
      );
    };
    function onAbort() { stop(); }

    child.stdin?.on('error', () => {});
    child.once('error', err => stop(err?.message || String(err)));
    child.once('close', code => { if (!cleanup) finish(code); });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => stop('Timed out after ' + timeoutMs + 'ms', true), timeoutMs);
    }
    try { attach(child, stop); } catch (err) { stop(err?.message || String(err)); }
  });
}

async function execProcess(cmd, args, {
  env = process.env, cwd, workspaceRoot, timeoutMs = CODEX_PROBE_TIMEOUT_MS, maxBytes = MAX_PROBE_BYTES,
  spawnFn = spawn, signal, exactExecutable
} = {}) {
  let stdout = '';
  let stderr = '';
  const result = await runProbeProcess(cmd, args, { env, cwd, workspaceRoot, timeoutMs, spawnFn, signal, exactExecutable }, child => {
    child.stdin?.end();
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      if (stdout.length < maxBytes) stdout += chunk.slice(0, maxBytes - stdout.length);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length);
    });
  });
  return { ...result, stdout, stderr };
}

function stripTomlInlineComment(raw) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === '\'') {
        inSingle = false;
      }
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '\'') {
      inSingle = true;
    } else if (ch === '#') {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseTomlStringValue(raw) {
  const trimmed = stripTomlInlineComment(raw);
  if (!trimmed) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (trimmed.startsWith('\'') && trimmed.endsWith('\'') && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return '';
}

function parseTomlPositiveInt(raw) {
  const trimmed = stripTomlInlineComment(raw);
  if (!trimmed) return null;
  const clean = trimmed.replaceAll('_', '');
  if (!/^\d+$/.test(clean)) return null;
  const num = Number(clean);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export function readCodexConfigDefaults({
  home = homedir(),
  env = process.env,
  existsFn = existsSync,
  readFileFn = readFileSync
} = {}) {
  const result = {
    model: '',
    reasoningEffort: '',
    contextWindow: null
  };
  const configPath = join(resolveCodexHome({ home, env }), 'config.toml');
  if (!safeExists(existsFn, configPath)) return result;

  let content = '';
  try {
    content = String(readFileFn(configPath, 'utf8') || '');
  } catch {
    return result;
  }

  if (content.charCodeAt(0) === 0xfeff) {
    content = content.slice(1);
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    // Stop immediately at any [section] or [[array]] header.
    if (line.startsWith('[')) break;

    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const valuePart = match[2];

    // Strictly whitelist ONLY model, model_reasoning_effort, and model_context_window.
    if (key === 'model') {
      const parsed = parseTomlStringValue(valuePart).trim();
      if (isValidCodexModel(parsed)) {
        result.model = parsed;
      }
    } else if (key === 'model_reasoning_effort') {
      const parsed = parseTomlStringValue(valuePart).trim();
      if (isValidReasoningEffort(parsed)) {
        result.reasoningEffort = parsed;
      }
    } else if (key === 'model_context_window') {
      const parsed = parseTomlPositiveInt(valuePart);
      if (parsed !== null) {
        result.contextWindow = parsed;
      }
    }
  }

  return result;
}

export async function detectCodexBinary(opts = {}) {
  const {
    force = false,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    existsFn = existsSync,
    execFn = execProcess,
    spawnFn = spawn,
    workspaceRoot,
    signal,
    now = () => Date.now()
  } = opts;

  checkProbeSignal(signal);
  const cacheKey = buildCacheKey({ platform, home, env });
  if (!force) {
    const cached = binaryCache.get(cacheKey);
    if (cached && now() - cached.at < CODEX_BINARY_CACHE_TTL_MS) {
      return { ...cached.value };
    }
  }

  const codexHome = resolveCodexHome({ home, env });
  const hasCodexHome = safeExists(existsFn, codexHome);
  const childEnv = buildCodexChildEnv(env);
  const runCmd = async (cmd, args, cmdOpts = {}) => {
    checkProbeSignal(signal);
    const result = await execFn(cmd, args, { env: childEnv, ...cmdOpts, workspaceRoot, spawnFn, signal });
    checkProbeSignal(signal);
    return result;
  };

  const candidates = [];
  const seen = new Set();
  const addCandidate = (binPath, source, fromPath, checkExists) => {
    const trimmed = typeof binPath === 'string' ? binPath.trim() : '';
    if (!trimmed) return;
    const dedupKey = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    candidates.push({ path: trimmed, source, fromPath, checkExists });
  };

  const probeCandidate = async cand => {
    if (cand.checkExists && !safeExists(existsFn, cand.path)) return null;
    const probe = await runCmd(cand.path, ['--version'], { timeoutMs: CODEX_PROBE_TIMEOUT_MS });
    // 仅退出码为 0 的候选才可使用。
    if (probe && probe.ok === true && probe.exitCode === 0) {
      const detected = {
        available: true,
        path: cand.path,
        version: parseVersionString(probe.stdout, probe.stderr),
        source: cand.source,
        fromPath: cand.fromPath,
        hasCodexHome
      };
      binaryCache.set(cacheKey, { at: now(), value: detected });
      return { ...detected };
    }
    return null;
  };

  // 先探测 PATH 中的候选。
  if (platform === 'win32') {
    const runSystemProbe = (relParts, args, timeoutMs, envOverrides) => {
      checkProbeSignal(signal);
      const binary = resolveTrustedWindowsSystemBinary(relParts, { workspaceRoot, env });
      if (!binary) return null;
      // 用已校验的根目录替换探测环境中的 SystemRoot 和 WINDIR，不区分变量名大小写。
      const replacements = { ...envOverrides, SystemRoot: binary.systemRoot, WINDIR: binary.systemRoot };
      const replacedKeys = new Set(Object.keys(replacements).map(key => key.toUpperCase()));
      const probeEnv = { ...childEnv };
      for (const key of Object.keys(probeEnv)) {
        if (replacedKeys.has(key.toUpperCase())) delete probeEnv[key];
      }
      return runCmd(binary.file, args, { env: { ...probeEnv, ...replacements }, timeoutMs, exactExecutable: true });
    };

    // where 默认会搜索当前目录，显式限定为 PATH。
    const whereRes = await runSystemProbe(['where.exe'], ['$PATH:codex'], CODEX_PROBE_TIMEOUT_MS, {
      PATH: windowsDiscoveryPath(childEnv), PATHEXT: windowsDiscoveryPathExt(childEnv)
    });
    if (whereRes?.ok && whereRes.stdout) {
      const lines = whereRes.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
      // Windows 优先尝试原生 exe，而不是命令包装脚本。
      lines.sort((a, b) => {
        const aExe = a.toLowerCase().endsWith('.exe') ? 0 : 1;
        const bExe = b.toLowerCase().endsWith('.exe') ? 0 : 1;
        return aExe - bExe;
      });
      for (const line of lines) {
        if (line.toLowerCase().endsWith('.ps1')) continue;
        addCandidate(line, isDesktopBundlePath(line) ? 'codex-desktop' : 'codex-cli', true, false);
      }
      // PATH 中的候选可用时，无需再探测 MSIX。
      while (candidates.length) {
        const hit = await probeCandidate(candidates.shift());
        if (hit) return hit;
      }
    }

    // 探测 Windows Store 安装的 Codex。
    const appxRes = await runSystemProbe(
      WINDOWS_POWERSHELL_PARTS,
      ['-NoProfile', '-NonInteractive', '-Command', "(Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1).InstallLocation"],
      CODEX_APPX_TIMEOUT_MS
    );
    if (appxRes?.ok && appxRes.stdout) {
      const installLocation = appxRes.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean) || '';
      if (installLocation) {
        addCandidate(join(installLocation, 'app', 'resources', 'codex.exe'), 'codex-desktop', false, true);
      }
    }

    // 探测用户目录下安装的 Codex。
    const localAppData = (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
      ? env.LOCALAPPDATA.trim()
      : join(home, 'AppData', 'Local');
    addCandidate(join(localAppData, 'Programs', 'Codex', 'resources', 'codex.exe'), 'codex-desktop', false, true);
  } else {
    const whichRes = await runCmd('which', ['codex'], { timeoutMs: CODEX_PROBE_TIMEOUT_MS });
    if (whichRes?.ok && whichRes.stdout) {
      const lines = whichRes.stdout
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
      for (const line of lines) {
        addCandidate(line, isDesktopBundlePath(line) ? 'codex-desktop' : 'codex-cli', true, false);
      }
    }

    if (platform === 'darwin') {
      addCandidate('/Applications/Codex.app/Contents/Resources/codex', 'codex-desktop', false, true);
      addCandidate(join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'), 'codex-desktop', false, true);
    } else {
      addCandidate(join(home, '.local', 'bin', 'codex'), 'codex-cli', false, true);
      addCandidate(join(home, '.npm-global', 'bin', 'codex'), 'codex-cli', false, true);
    }
  }

  for (const cand of candidates) {
    const hit = await probeCandidate(cand);
    if (hit) return hit;
  }

  const unavailable = {
    available: false,
    path: '',
    version: '',
    source: '',
    fromPath: false,
    hasCodexHome
  };
  binaryCache.set(cacheKey, { at: now(), value: unavailable });
  return { ...unavailable };
}

export function normalizeCodexModelEntry(m) {
  if (!m || typeof m !== 'object') return null;
  // Preserve EXACT case-sensitive model slug (fallback id / slug)
  const exactSlug = (typeof m.model === 'string' && m.model.trim())
    ? m.model.trim()
    : ((typeof m.id === 'string' && m.id.trim())
      ? m.id.trim()
      : ((typeof m.slug === 'string' && m.slug.trim()) ? m.slug.trim() : ''));
  if (!exactSlug || !isValidCodexModel(exactSlug)) return null;

  const rawDisplayName = (typeof m.displayName === 'string' && m.displayName.trim())
    ? m.displayName.trim()
    : ((typeof m.display_name === 'string' && m.display_name.trim()) ? m.display_name.trim() : exactSlug);
  const displayName = rawDisplayName.replace(/\s*[\u00B7\u2022\u2027\u30FB]\s*/g, ' / ').trim() || exactSlug;
  const description = typeof m.description === 'string' ? m.description.trim() : '';
  const isDefault = Boolean(m.isDefault ?? m.is_default);

  const rawDefaultEffort = typeof m.defaultReasoningEffort === 'string'
    ? m.defaultReasoningEffort.trim()
    : (typeof m.default_reasoning_level === 'string'
      ? m.default_reasoning_level.trim()
      : (typeof m.default_reasoning_effort === 'string' ? m.default_reasoning_effort.trim() : ''));
  const defaultReasoningEffort = isValidReasoningEffort(rawDefaultEffort) ? rawDefaultEffort : '';

  const rawEfforts = Array.isArray(m.supportedReasoningEfforts)
    ? m.supportedReasoningEfforts
    : (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : []);
  const seenEfforts = new Set();
  const supportedReasoningEfforts = [];
  for (const item of rawEfforts) {
    const effort = typeof item === 'string'
      ? item.trim()
      : String(item?.reasoningEffort ?? item?.effort ?? '').trim();
    if (!effort || !isValidReasoningEffort(effort) || seenEfforts.has(effort)) continue;
    seenEfforts.add(effort);
    const desc = (item && typeof item === 'object' && typeof item.description === 'string')
      ? item.description.trim()
      : '';
    supportedReasoningEfforts.push({ reasoningEffort: effort, description: desc });
  }

  let contextWindow = null;
  for (const rawCtx of [m.contextWindow, m.modelContextWindow, m.context_window, m.max_context_window]) {
    if (typeof rawCtx === 'number' && Number.isFinite(rawCtx) && rawCtx > 0) {
      contextWindow = Math.floor(rawCtx);
      break;
    }
  }

  return {
    model: exactSlug,
    displayName,
    description,
    isDefault,
    defaultReasoningEffort,
    supportedReasoningEfforts,
    contextWindow
  };
}

async function queryCodexAppServer({ binPath, env, workspaceRoot, spawnFn, signal, timeoutMs = CODEX_APP_SERVER_TIMEOUT_MS }) {
  let rawModels = null;
  let rawConfig = null;
  let configGraceTimer;
  let shutdownTimer;
  try {
    await runProbeProcess(binPath, ['app-server', '--listen', 'stdio://'], {
      env: buildCodexChildEnv(env), workspaceRoot, timeoutMs, spawnFn, signal
    }, (child, stop) => {
      let buf = '';
      let modelsReceived = false;
      let configReceived = false;
      let shuttingDown = false;
      const beginShutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        clearTimeout(configGraceTimer);
        try { child.stdin?.end(); } catch {}
        shutdownTimer = setTimeout(stop, CODEX_SHUTDOWN_GRACE_MS);
      };
      const safeWrite = obj => {
        try {
          if (child.stdin?.writable && !child.stdin.destroyed) child.stdin.write(JSON.stringify(obj) + '\n');
        } catch {}
      };

      const handleLine = line => {
        if (!line || shuttingDown) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (msg.id === 1) {
          if (msg.error) {
            beginShutdown();
            return;
          }
          safeWrite({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
          safeWrite({ jsonrpc: '2.0', id: 2, method: 'model/list', params: { limit: 100, includeHidden: false } });
          safeWrite({ jsonrpc: '2.0', id: 3, method: 'config/read', params: {} });
          return;
        }

        if (msg.id === 2) {
          modelsReceived = true;
          if (!msg.error && msg.result) {
            const list = Array.isArray(msg.result.data)
              ? msg.result.data
              : (Array.isArray(msg.result.models) ? msg.result.models : (Array.isArray(msg.result) ? msg.result : null));
            if (list) rawModels = list;
          }
          if (configReceived) {
            beginShutdown();
          } else {
            configGraceTimer ??= setTimeout(beginShutdown, CODEX_CONFIG_WAIT_GRACE_MS);
          }
          return;
        }

        if (msg.id === 3) {
          configReceived = true;
          if (!msg.error && msg.result && typeof msg.result === 'object') {
            rawConfig = msg.result.config && typeof msg.result.config === 'object'
              ? msg.result.config
              : msg.result;
          }
          if (modelsReceived) {
            beginShutdown();
          }
        }
      };

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', chunk => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const line of lines) handleLine(line.trim());
      });
      child.stdout?.on('end', () => handleLine(buf.trim()));
      child.stderr?.resume();
      safeWrite({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'agy-powertools', version: '2.18.0' },
          capabilities: { experimentalApi: true }
        }
      });
    });
  } finally {
    clearTimeout(configGraceTimer);
    clearTimeout(shutdownTimer);
  }
  return { ok: Array.isArray(rawModels), models: rawModels || [], config: rawConfig };
}

function extractSafeRpcConfig(rawConfig) {
  if (!rawConfig || typeof rawConfig !== 'object') {
    return { model: '', reasoningEffort: '', contextWindow: null };
  }
  const model = (typeof rawConfig.model === 'string' && isValidCodexModel(rawConfig.model))
    ? rawConfig.model.trim()
    : '';
  const reasoningEffort = (typeof rawConfig.model_reasoning_effort === 'string' && isValidReasoningEffort(rawConfig.model_reasoning_effort))
    ? rawConfig.model_reasoning_effort.trim()
    : '';
  const rawCtx = rawConfig.model_context_window;
  const contextWindow = (typeof rawCtx === 'number' && Number.isFinite(rawCtx) && rawCtx > 0)
    ? Math.floor(rawCtx)
    : null;
  return { model, reasoningEffort, contextWindow };
}

function deduplicateModels(rawList) {
  const seen = new Set();
  const out = [];
  for (const item of rawList || []) {
    const normalized = normalizeCodexModelEntry(item);
    if (!normalized) continue;
    // Exact case-sensitive deduplication
    if (seen.has(normalized.model)) continue;
    seen.add(normalized.model);
    out.push(normalized);
  }
  return out;
}

export async function listCodexModels(opts = {}) {
  const {
    force = false,
    home = homedir(),
    env = process.env,
    platform = process.platform,
    existsFn = existsSync,
    readFileFn = readFileSync,
    execFn = execProcess,
    spawnFn = spawn,
    workspaceRoot,
    signal,
    detectFn,
    now = () => Date.now()
  } = opts;

  checkProbeSignal(signal);
  // 工作区根目录仅用于启动前校验 Windows 系统二进制，不参与模型目录缓存。
  const cacheKey = buildCacheKey({ platform, home, env });
  if (!force) {
    const cached = modelsCache.get(cacheKey);
    if (cached && now() - cached.at < CODEX_MODELS_CACHE_TTL_MS) {
      return structuredClone(cached.value);
    }
  }

  const detect = typeof detectFn === 'function' ? detectFn : detectCodexBinary;
  const detected = await detect({ force, home, env, platform, existsFn, execFn, spawnFn, workspaceRoot, signal, now });
  checkProbeSignal(signal);

  if (!detected?.available) {
    const unavailable = {
      available: false,
      path: '',
      version: '',
      source: '',
      fromPath: false,
      hasCodexHome: Boolean(detected?.hasCodexHome),
      defaultModel: '',
      defaultEffort: '',
      defaultContextWindow: null,
      models: []
    };
    modelsCache.set(cacheKey, { at: now(), value: unavailable });
    return structuredClone(unavailable);
  }

  const configDefaults = readCodexConfigDefaults({ home, env, existsFn, readFileFn });
  let models = [];
  let rpcConfig = { model: '', reasoningEffort: '', contextWindow: null };

  // 优先通过短生命周期的 app-server 获取模型列表。
  const appServerRes = await queryCodexAppServer({
    binPath: detected.path,
    env,
    workspaceRoot,
    spawnFn,
    signal
  });
  checkProbeSignal(signal);
  rpcConfig = extractSafeRpcConfig(appServerRes.config);
  if (appServerRes.ok && appServerRes.models.length > 0) {
    models = deduplicateModels(appServerRes.models);
  }

  // app-server 不可用时尝试 debug models。
  if (models.length === 0) {
    const debugRes = await execFn(detected.path, ['debug', 'models'], {
      env: buildCodexChildEnv(env),
      timeoutMs: CODEX_DEBUG_MODELS_TIMEOUT_MS,
      maxBytes: MAX_DEBUG_MODELS_BYTES,
      workspaceRoot,
      spawnFn,
      signal
    });
    checkProbeSignal(signal);
    if (debugRes?.ok && debugRes.stdout) {
      try {
        const parsed = JSON.parse(debugRes.stdout);
        const rawList = Array.isArray(parsed?.models)
          ? parsed.models
          : (Array.isArray(parsed?.data) ? parsed.data : (Array.isArray(parsed) ? parsed : []));
        const visibleList = rawList.filter(item => item && item.hidden !== true && item.visibility !== 'hide' && item.visibility !== 'hidden');
        models = deduplicateModels(visibleList);
      } catch {
        // Ignore parse failure and fall through to static fallback
      }
    }
  }

  const flaggedDefault = models.find(m => m.isDefault);
  const defaultModel = rpcConfig.model || configDefaults.model || flaggedDefault?.model || '';
  const matchedDefault = defaultModel ? models.find(m => m.model === defaultModel) : flaggedDefault;
  const defaultEffort = rpcConfig.reasoningEffort
    || configDefaults.reasoningEffort
    || matchedDefault?.defaultReasoningEffort
    || flaggedDefault?.defaultReasoningEffort
    || '';
  // Configuration is a local budget, not evidence of model capacity.
  const defaultContextWindow = rpcConfig.contextWindow || configDefaults.contextWindow || null;

  // Static fallback: include defaultModel from config if both dynamic probes failed
  if (models.length === 0 && defaultModel) {
    models.push({
      model: defaultModel,
      displayName: defaultModel,
      description: '',
      isDefault: true,
      defaultReasoningEffort: defaultEffort,
      supportedReasoningEfforts: defaultEffort ? [{ reasoningEffort: defaultEffort, description: '' }] : [],
      contextWindow: null
    });
  }

  const payload = {
    available: true,
    path: detected.path,
    version: detected.version,
    source: detected.source,
    fromPath: Boolean(detected.fromPath),
    hasCodexHome: Boolean(detected.hasCodexHome),
    defaultModel,
    defaultEffort,
    defaultContextWindow,
    models
  };
  modelsCache.set(cacheKey, { at: now(), value: payload });
  return structuredClone(payload);
}

export function buildCodexResumeCommand({ binPath = '', fromPath = false, sessionId = '' } = {}) {
  const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!cleanId || !isValidCodexSessionId(cleanId)) return '';
  if (fromPath) {
    return `codex resume ${cleanId}`;
  }
  const cleanBin = typeof binPath === 'string' ? binPath.trim() : '';
  if (!cleanBin) {
    return `codex resume ${cleanId}`;
  }
  return `"${cleanBin.replaceAll('"', '\\"')}" resume ${cleanId}`;
}

function mapPermissionToSandbox(permission) {
  if (permission === 'workspace-write' || permission === 'workspace-exec') {
    return 'workspace-write';
  }
  return 'read-only';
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

function countDiffLines(diffText) {
  if (typeof diffText !== 'string' || !diffText) return { added: 0, removed: 0 };
  let added = 0;
  let removed = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

function extractItemText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string' && item.text) return item.text;
  const parts = [];
  for (const field of [item.summary, item.content]) {
    if (typeof field === 'string' && field) {
      parts.push(field);
    } else if (Array.isArray(field)) {
      for (const entry of field) {
        if (typeof entry === 'string' && entry) parts.push(entry);
        else if (entry && typeof entry === 'object' && typeof entry.text === 'string' && entry.text) {
          parts.push(entry.text);
        }
      }
    }
  }
  return parts.join('\n').trim();
}

function extractContextWindowFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  for (const candidate of [
    ev.model_context_window,
    ev.modelContextWindow,
    ev.context_window,
    ev.contextWindow,
    ev.payload?.model_context_window,
    ev.payload?.modelContextWindow,
    ev.info?.model_context_window,
    ev.info?.context_window
  ]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return Math.floor(candidate);
    }
  }
  return null;
}

const WINDOWS_REQUIRED_CHILD_ENV = [
  'HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'SYSTEMDRIVE', 'SYSTEMROOT',
  'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'
];

const WINDOWS_JOB_HOST_DLL_ENV = 'AGY_JOB_HOST_DLL_B64';
const WINDOWS_MAX_ENV_VALUE_CHARS = 32_767;

const WINDOWS_JOB_HOST_COMPILE = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $source = @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class AgyJobHost {
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const uint STARTF_USESTDHANDLES = 0x100, CREATE_NO_WINDOW = 0x08000000, CREATE_UNICODE_ENVIRONMENT = 0x400;
    const uint HANDLE_FLAG_INHERIT = 1, WAIT_OBJECT_0 = 0;
    const int JobObjectExtendedLimitInformation = 9;

    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes {
        public uint Size;
        public IntPtr Descriptor;
        public int Inherit;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfo {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public ushort ShowWindow, Reserved2Size;
        public IntPtr Reserved2, Stdin, Stdout, Stderr;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInformation {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("msvcrt.dll", CallingConvention = CallingConvention.Cdecl)] static extern IntPtr _get_osfhandle(int fd);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write,
        ref SecurityAttributes attributes, uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttrs,
        IntPtr threadAttrs, bool inheritHandles, uint flags, IntPtr env, string cwd,
        ref StartupInfo startup, out ProcessInformation process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint millis);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern void ExitProcess(uint code);
    [DllImport("kernel32.dll")] static extern bool PeekNamedPipe(IntPtr pipe, IntPtr buffer, uint size,
        IntPtr bytesRead, IntPtr available, IntPtr bytesLeft);

    static IntPtr CreateOutputPipe(out IntPtr writer) {
        var attributes = new SecurityAttributes { Size = (uint)Marshal.SizeOf(typeof(SecurityAttributes)), Inherit = 1 };
        IntPtr reader;
        if (!CreatePipe(out reader, out writer, ref attributes, 0)
            || !SetHandleInformation(reader, HANDLE_FLAG_INHERIT, 0)) throw new Win32Exception();
        return reader;
    }

    static Task RelayOutput(IntPtr reader, IntPtr writer) {
        return Task.Factory.StartNew(() => {
            using (var input = new FileStream(new SafeFileHandle(reader, true), FileAccess.Read))
            using (var output = new FileStream(new SafeFileHandle(writer, false), FileAccess.Write, 1)) {
                input.CopyTo(output);
            }
        }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
    }

    public static void Run() {
        // 控制管道独立于目标的 stdin，也不能传给目标或其后代。
        IntPtr control = _get_osfhandle(3);
        if (!SetHandleInformation(control, HANDLE_FLAG_INHERIT, 0)) throw new Win32Exception();
        using (var reader = new BinaryReader(new FileStream(new SafeFileHandle(control, false), FileAccess.Read, 1))) {
            byte[] payload = reader.ReadBytes(reader.ReadInt32());
            if (!PeekNamedPipe(control, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero)) return;
            string[] launch = Encoding.Unicode.GetString(payload).Split(new[] { '\0' }, 4);
            IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception();
            var limits = new ExtendedLimits();
            limits.Basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // 先把宿主加入 Job，目标从创建瞬间就继承归属，不存在启动后再挂接的窗口。
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(ExtendedLimits)))
                || !AssignProcessToJobObject(job, GetCurrentProcess())) {
                var error = new Win32Exception();
                CloseHandle(job);
                throw error;
            }

            // 启动消息之后控制管道只用于监视连接，关闭时立即终止整个 Job。
            var watchControl = new Thread(() => {
                try { reader.ReadByte(); } catch (IOException) {}
                finally {
                    TerminateJobObject(job, 1);
                    CloseHandle(job);
                }
            }) { IsBackground = true };
            watchControl.Start();

            var startup = new StartupInfo();
            startup.Size = (uint)Marshal.SizeOf(typeof(StartupInfo));
            startup.Flags = STARTF_USESTDHANDLES;
            startup.Stdin = GetStdHandle(-10);
            IntPtr stdout = GetStdHandle(-11), stderr = GetStdHandle(-12);
            if (!SetHandleInformation(stdout, HANDLE_FLAG_INHERIT, 0)
                || !SetHandleInformation(stderr, HANDLE_FLAG_INHERIT, 0)) throw new Win32Exception();
            IntPtr stdoutReader = CreateOutputPipe(out startup.Stdout);
            IntPtr stderrReader = CreateOutputPipe(out startup.Stderr);
            ProcessInformation child;
            IntPtr env = Marshal.StringToHGlobalUni(launch[3]);
            try {
                if (!CreateProcessW(launch[0], new StringBuilder(launch[1]), IntPtr.Zero, IntPtr.Zero,
                    true, CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, env, launch[2], ref startup, out child))
                    throw new Win32Exception();
            } finally { Marshal.FreeHGlobal(env); }
            CloseHandle(child.Thread);
            CloseHandle(startup.Stdin);
            CloseHandle(startup.Stdout);
            CloseHandle(startup.Stderr);

            // 单独转发两个原始字节流，不依赖 PowerShell 自身输出句柄的关闭时机。
            var outTask = RelayOutput(stdoutReader, stdout);
            var errTask = RelayOutput(stderrReader, stderr);
            // 根进程退出后仍保留 Job，直到后代归还两个输出管道，或 Node 关闭控制管道。
            if (WaitForSingleObject(child.Process, uint.MaxValue) != WAIT_OBJECT_0) throw new Win32Exception();
            Task.WaitAll(outTask, errTask);
            uint code;
            if (!GetExitCodeProcess(child.Process, out code)) throw new Win32Exception();
            CloseHandle(child.Process);
            // 由内核随宿主退出关闭最后一个 Job 句柄，同时保留目标退出码。
            ExitProcess(code);
        }
    }
}
'@
  Add-Type -TypeDefinition $source -OutputAssembly (Join-Path $env:TEMP 'AgyJobHost.dll')
} catch {
  [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
  exit 1
}
`, 'utf16le').toString('base64');

const WINDOWS_JOB_HOST = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
try {
  [void][Reflection.Assembly]::Load([Convert]::FromBase64String($env:${WINDOWS_JOB_HOST_DLL_ENV}))
  [Environment]::SetEnvironmentVariable('${WINDOWS_JOB_HOST_DLL_ENV}', $null)
  [AgyJobHost]::Run()
} catch {
  [Console]::Error.WriteLine('Windows Job Object: ' + $_.Exception.GetBaseException().Message)
  exit 1
}
`, 'utf16le').toString('base64');

function quoteWindowsArg(arg) {
  if (arg && !/[ \t"]/.test(arg)) return arg;
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

const WINDOWS_DRIVE_ABSOLUTE_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_POWERSHELL_PARTS = ['WindowsPowerShell', 'v1.0', 'powershell.exe'];

// 盘符绝对路径以外的写法一律拒绝，包括 UNC 和设备路径。
const isWindowsDriveAbsolute = path => typeof path === 'string' && WINDOWS_DRIVE_ABSOLUTE_RE.test(path);

function resolveWindowsProtectedDirs({ cwd, workspaceRoot, tempDir }) {
  const serviceCwd = process.cwd();
  const protectedDirs = new Set();
  for (const dir of new Set([serviceCwd, cwd, workspaceRoot, tempDir].filter(Boolean))) {
    try {
      const absoluteDir = win32.resolve(serviceCwd, dir);
      if (!isWindowsDriveAbsolute(absoluteDir)) return null;
      const realDir = realpathSync.native(absoluteDir);
      // 工作目录若经共享名访问，无法证明本机盘符候选不会指向同一目录。
      if (!isWindowsDriveAbsolute(realDir)) return null;
      protectedDirs.add(absoluteDir);
      protectedDirs.add(realDir);
    } catch { return null; }
  }

  return protectedDirs;
}

function isOutsideWindowsProtectedDirs(candidate, protectedDirs) {
  return isWindowsDriveAbsolute(candidate) && [...protectedDirs].every(dir => {
    const rel = win32.relative(dir, candidate);
    return rel === '..' || rel.startsWith('..\\') || win32.isAbsolute(rel);
  });
}

function resolveTrustedWindowsSystemBinary(relParts, { cwd, workspaceRoot, tempDir, env = process.env } = {}) {
  const protectedDirs = resolveWindowsProtectedDirs({ cwd, workspaceRoot, tempDir });
  if (!protectedDirs) return null;
  const realpath = realpathSync.native;
  const isTrusted = candidate => isOutsideWindowsProtectedDirs(candidate, protectedDirs);
  const trustedRealpath = candidate => {
    if (!isTrusted(candidate)) return null;
    const real = realpath(candidate);
    return isTrusted(real) ? real : null;
  };

  const readRoot = key => readWindowsEnv(env, key) ?? readWindowsEnv(process.env, key);
  const roots = [readRoot('SYSTEMROOT'), readRoot('WINDIR'), 'C:\\Windows'];
  const parts = ['System32', ...relParts];
  for (const root of new Set(roots)) {
    if (!isWindowsDriveAbsolute(root) || !isTrusted(win32.join(root, ...parts))) continue;
    try {
      const systemRoot = trustedRealpath(root);
      if (!systemRoot) continue;
      // 逐级校验，防止中间目录进入工作区后又被下一级链接掩盖。
      let file = systemRoot;
      for (const part of parts) {
        file = trustedRealpath(win32.join(file, part));
        if (!file) break;
      }
      if (file && statSync(file).isFile()) return { file, systemRoot };
    } catch {}
  }
  return null;
}

function readWindowsEnv(env, name) {
  const key = Object.keys(env || {}).sort().find(key => key.toUpperCase() === name && env[key] != null);
  return key === undefined ? undefined : env[key];
}

function windowsPathDirs(pathEnv, cwd) {
  return String(pathEnv ?? '').split(';')
    .map(entry => resolve(cwd, entry.trim().replace(/^"(.*)"$/, '$1')))
    .filter(dir => dir.toLowerCase() !== cwd.toLowerCase());
}

function windowsDiscoveryPath(env) {
  return windowsPathDirs(readWindowsEnv(env, 'PATH') ?? process.env.PATH, process.cwd()).join(';');
}

function windowsDiscoveryPathExt(env) {
  return String(readWindowsEnv(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD');
}

function resolveWindowsExecutable(command, cwd, vars) {
  if (/\.(?:bat|cmd)$/i.test(command)) throw makeCodedError('EINVAL', 'Batch files require an explicit shell on Windows');
  const dirs = [];
  if (/[\\/:]/.test(command)) {
    dirs.push(cwd);
  } else {
    // 标准 PATH 优先，空项和指向当前目录的项不得绕过当前目录搜索策略。
    dirs.push(...windowsPathDirs(vars.get('PATH')?.[1], cwd));
    // 与 NeedCurrentDirectoryForExePathW 一致，变量存在即可禁用，无需判断其值。
    if (!vars.has('NODEFAULTCURRENTDIRECTORYINEXEPATH')) dirs.push(cwd);
  }
  const extensions = extname(command) ? ['', '.com', '.exe'] : ['.com', '.exe'];
  for (const dir of dirs) {
    const base = resolve(dir, command);
    for (const extension of extensions) {
      const candidate = base + extension;
      try {
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      } catch {}
    }
  }
  throw makeCodedError('ENOENT', 'Executable not found: ' + command);
}

let windowsJobHostDllB64;

function compileWindowsJobHost(host, protectedDirs) {
  try {
    const rawTempParent = tmpdir();
    if (!isWindowsDriveAbsolute(rawTempParent)) {
      throw new Error('The compiler temporary directory must be a local drive-absolute path');
    }
    const tempParent = realpathSync.native(rawTempParent);
    const dirs = resolveWindowsProtectedDirs(protectedDirs);
    if (!dirs || !isOutsideWindowsProtectedDirs(tempParent, dirs)) {
      throw new Error('The compiler temporary directory must be outside the workspace and working directories');
    }
    const tempDir = mkdtempSync(join(tempParent, 'agy-job-host-'));
    try {
      const compiler = resolveTrustedWindowsSystemBinary(WINDOWS_POWERSHELL_PARTS, { ...protectedDirs, tempDir });
      if (compiler?.file !== host.file || compiler.systemRoot !== host.systemRoot) {
        throw new Error('PowerShell is not trusted with the compiler temporary directory');
      }
      const result = spawnSync(compiler.file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', WINDOWS_JOB_HOST_COMPILE], {
        cwd: dirname(compiler.file), windowsHide: true, timeout: 30_000,
        env: { SystemRoot: compiler.systemRoot, WINDIR: compiler.systemRoot, TEMP: tempDir, TMP: tempDir }
      });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        throw new Error(result.stderr?.toString().trim() || `PowerShell exited with ${result.status ?? result.signal}`);
      }
      const dll = readFileSync(join(tempDir, 'AgyJobHost.dll'));
      if (!dll.length) throw new Error('The compiled assembly is empty');
      const dllB64 = dll.toString('base64');
      if (dllB64.length > WINDOWS_MAX_ENV_VALUE_CHARS) {
        throw new Error(`The compiled assembly exceeds the Windows environment value limit (${WINDOWS_MAX_ENV_VALUE_CHARS} characters)`);
      }
      return dllB64;
    } finally {
      rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  } catch (cause) {
    throw makeCodedError('WINDOWS_JOB_HOST_COMPILE_FAILED', `Failed to compile the Windows Job host: ${cause.message}`, { cause });
  }
}

function spawnWindowsJobProcess(command, args, options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const vars = new Map();
  for (const key of Object.keys(env).sort()) {
    const upper = key.toUpperCase();
    if (upper === WINDOWS_JOB_HOST_DLL_ENV) continue;
    if (env[key] !== undefined && !vars.has(upper)) vars.set(upper, [key, String(env[key])]);
  }
  // 和 libuv 一样补齐未显式提供的 Windows 必需变量，不继承宿主添加的变量。
  for (const key of WINDOWS_REQUIRED_CHILD_ENV) {
    if (!vars.has(key) && process.env[key] !== undefined) vars.set(key, [key, process.env[key]]);
  }
  const argv = [command, ...args].map(String);
  if (argv.some(arg => arg.includes('\0')) || [...vars.values()].some(pair => pair.some(s => s.includes('\0')))) {
    throw makeCodedError('EINVAL', 'Process arguments and environment must not contain NUL');
  }
  // 已校验的系统二进制只按原路径启动，不再尝试补扩展名。
  const file = options.exactExecutable ? command : resolveWindowsExecutable(command, cwd, vars);
  const commandLine = argv.map(quoteWindowsArg).join(' ');
  const envBlock = [...vars.keys()].sort().map(key => vars.get(key).join('=')).join('\0') + '\0\0';
  const payload = Buffer.from([file, commandLine, cwd, envBlock].join('\0'), 'utf16le');
  const header = Buffer.alloc(4);
  header.writeInt32LE(payload.length);
  // Job 宿主只使用服务进程的环境，不由目标进程的环境指定。
  const protectedDirs = { cwd, workspaceRoot: options.workspaceRoot };
  const host = resolveTrustedWindowsSystemBinary(WINDOWS_POWERSHELL_PARTS, protectedDirs);
  if (!host) throw makeCodedError('WINDOWS_JOB_HOST_UNAVAILABLE', 'No trusted PowerShell executable found for the Windows Job host');
  // Cache only after the DLL was read and its temporary directory removed.
  windowsJobHostDllB64 ??= compileWindowsJobHost(host, protectedDirs);
  const [stdin = 'pipe', stdout = 'pipe', stderr = 'pipe'] = Array.isArray(options.stdio)
    ? options.stdio : Array(3).fill(options.stdio ?? 'pipe');
  const child = spawn(host.file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', WINDOWS_JOB_HOST], {
    // 不让 libuv 为宿主补入被拒绝的系统目录。目标的环境仍由私有控制管道传递。
    cwd: dirname(host.file),
    env: { SystemRoot: host.systemRoot, WINDIR: host.systemRoot, [WINDOWS_JOB_HOST_DLL_ENV]: windowsJobHostDllB64 },
    stdio: [stdin, stdout, stderr, 'pipe'], windowsHide: true, shell: false
  });
  const control = child.stdio[3];
  control.on('error', () => {});
  child.once('exit', () => control.destroy());
  child.once('error', () => control.destroy());
  control.write(Buffer.concat([header, payload]));

  return { child, control };
}

export function spawnManagedProcess(command, args, options, spawnFn = spawn) {
  const windows = process.platform === 'win32';
  // 注入的启动函数保留原接口；实际 Windows 启动统一通过 Job 托管。
  const managed = windows && spawnFn === spawn ? spawnWindowsJobProcess(command, args, options) : null;
  const child = managed?.child ?? spawnFn(command, args, { ...options, detached: !windows, windowsHide: true, shell: false });
  const pid = Number.isSafeInteger(child.pid) && child.pid > 1 ? child.pid : null;
  let exited = false;
  let closed = false;
  let termination;
  child.once('exit', () => { exited = true; });
  const closedEvent = new Promise(resolvePromise => child.once('close', code => {
    closed = true;
    resolvePromise(code);
  }));
  const waitForClose = ms => {
    if (closed) return closedEvent;
    let timer;
    return Promise.race([closedEvent, new Promise(resolvePromise => { timer = setTimeout(resolvePromise, ms); })])
      .finally(() => clearTimeout(timer));
  };
  const signalChild = sig => {
    if (!closed && !exited && child.exitCode == null && child.signalCode == null) {
      try { child.kill(sig); } catch {}
    }
  };
  const signalGroup = sig => {
    // 组长退出后，同组后代仍可能持有管道。
    try {
      if (pid) { process.kill(-pid, sig); return; }
    } catch {}
    signalChild(sig);
  };
  const terminate = () => (termination ??= Promise.resolve().then(async () => {
    if (windows) {
      if (managed) {
        managed.control.destroy();
        await waitForClose(PROCESS_KILL_GRACE_MS);
      }
      // 控制管道异常时也能通过结束宿主触发内核关闭 Job 句柄。
      signalChild('SIGKILL');
    } else {
      signalGroup('SIGTERM');
      await waitForClose(PROCESS_KILL_GRACE_MS);
      // 管道提前关闭不代表忽略 SIGTERM 的后代已经退出。
      signalGroup('SIGKILL');
    }
    await waitForClose(PROCESS_PIPE_GRACE_MS);
    if (closed) return closedEvent;
    // 即使某个进程脱离了进程树，也不能无限等待它关闭管道。
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref?.();
    return child.exitCode;
  }));
  return { child, terminate };
}

export async function runCodexExec(options = {}) {
  const { requestedContextWindow, signal, timeoutMs = 300_000, now = Date.now } = options;
  const parsed = parseContextWindowInput(requestedContextWindow ?? undefined);
  if (parsed.ok === false) throw makeCodedError(parsed.code, parsed.error);
  const startedAt = now();
  try {
    return await runCodexExecAttempt(options, parsed.tokens);
  } catch (err) {
    if (!parsed.tokens || !err.contextOverrideRejected || signal?.aborted) throw err;
    const remaining = timeoutMs > 0 ? timeoutMs - (now() - startedAt) : timeoutMs;
    if (timeoutMs > 0 && remaining <= 0) throw makeCodedError('TIMEOUT', 'Codex startup budget expired');
    const warning = 'Codex rejected model_context_window at startup; using its native context window.';
    try { options.onStepUpdate?.({ eventType: 'context-window-fallback', phase: 'starting', contextWindowFallback: true, warning }); } catch {}
    const result = await runCodexExecAttempt({ ...options, timeoutMs: remaining }, null);
    return { ...result, contextWindowFallback: true, warnings: [warning, ...result.warnings] };
  }
}

async function runCodexExecAttempt({
  binPath,
  fromPath = false,
  prompt,
  cwd = process.cwd(),
  permission = 'read-only',
  model = '',
  reasoningEffort = '',
  sessionId = '',
  timeoutMs = 300_000,
  signal,
  onStepUpdate,
  env = process.env,
  platform = process.platform,
  spawnFn = spawn,
  now = () => Date.now()
}, requestedContextWindow) {
  if (typeof binPath !== 'string' || !binPath.trim() || CONTROL_CHARS_RE.test(binPath)) {
    throw makeCodedError('invalid-codex-binary', 'Valid Codex binary path is required');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw makeCodedError('prompt-required', 'Prompt must be a non-empty string');
  }

  const cleanBin = binPath.trim();
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (cleanModel && !isValidCodexModel(cleanModel)) {
    throw makeCodedError('invalid-model', `Invalid Codex model slug: ${cleanModel}`);
  }

  const cleanEffort = typeof reasoningEffort === 'string' ? reasoningEffort.trim() : '';
  if (cleanEffort && !isValidReasoningEffort(cleanEffort)) {
    throw makeCodedError('invalid-reasoning-effort', `Invalid reasoning effort: ${cleanEffort}`);
  }

  const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (cleanSessionId && !isValidCodexSessionId(cleanSessionId)) {
    throw makeCodedError('invalid-session-id', `Invalid Codex session ID: ${cleanSessionId}`);
  }

  const sandboxMode = mapPermissionToSandbox(permission);
  // Headless `codex exec` runs with windowsHide: true and cannot complete interactive UAC
  // prompts from Codex Desktop's `[windows] sandbox = "elevated"` setting (which otherwise
  // stalls `exec_command` or exits with orchestrator_helper_exit_nonzero). Use Codex's
  // built-in restricted-token `unelevated` sandbox on Windows to keep full sandbox isolation
  // without hanging.
  const winSandboxArgs = platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : [];
  const args = cleanSessionId
    ? [
        'exec', 'resume', '--json', '--skip-git-repo-check',
        '-c', `sandbox_mode="${sandboxMode}"`,
        ...winSandboxArgs,
        ...(cleanModel ? ['-m', cleanModel] : []),
        ...(cleanEffort ? ['-c', `model_reasoning_effort="${cleanEffort}"`] : []),
        ...(requestedContextWindow ? ['-c', `model_context_window=${requestedContextWindow}`] : []),
        cleanSessionId,
        '-'
      ]
    : [
        'exec', '--json', '--skip-git-repo-check',
        '-C', cwd,
        '-s', sandboxMode,
        ...winSandboxArgs,
        ...(cleanModel ? ['-m', cleanModel] : []),
        ...(cleanEffort ? ['-c', `model_reasoning_effort="${cleanEffort}"`] : []),
        ...(requestedContextWindow ? ['-c', `model_context_window=${requestedContextWindow}`] : []),
        '-'
      ];

  return await new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(createAbortError(signal.reason));
      return;
    }

    const startedAt = now();
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer = null;
    let cleanup;
    let stdinWriteError = null;
    let stdoutBuf = '';
    let stderrText = '';

    let threadId = cleanSessionId;
    let resumeCommand = threadId ? buildCodexResumeCommand({ binPath: cleanBin, fromPath, sessionId: threadId }) : '';
    let finalText = '';
    let phase = 'starting';
    let executionObserved = false;
    let turnCompleted = false;
    let turnFailedError = '';
    const nonFatalWarnings = [];
    let contextWindow = null;
    let lastInputTokens = 0;
    let lastCachedTokens = 0;
    let speedTps = null;
    let usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };

    const steps = [];
    const itemStarts = new Map();
    const touchedMap = new Map();
    let toolCounter = 0;

    const getOrCreateStep = ({ startNew = false, itemStartedAt } = {}) => {
      if (startNew || steps.length === 0) {
        const next = {
          index: steps.length + 1,
          startedAt: Number.isFinite(itemStartedAt) ? itemStartedAt : now(),
          thinking: '', text: '', toolCalls: []
        };
        steps.push(next);
        return next;
      }
      return steps[steps.length - 1];
    };

    const recordTouched = (relPath, added = 0, removed = 0) => {
      if (!relPath) return;
      const prev = touchedMap.get(relPath) || { path: relPath, added: 0, removed: 0 };
      touchedMap.set(relPath, {
        path: relPath,
        added: prev.added + (Number(added) || 0),
        removed: prev.removed + (Number(removed) || 0)
      });
    };

    const buildTouchedSummary = () => {
      const touchedFiles = [];
      let totalAdded = 0;
      let totalRemoved = 0;
      for (const entry of touchedMap.values()) {
        touchedFiles.push({ ...entry });
        totalAdded += entry.added;
        totalRemoved += entry.removed;
      }
      return { touchedFiles, totalAdded, totalRemoved };
    };

    const emitUpdate = eventType => {
      if (typeof onStepUpdate !== 'function') return;
      const touch = buildTouchedSummary();
      try {
        onStepUpdate({
          eventType,
          threadId,
          resumeCommand,
          phase,
          steps: steps.map(s => ({
            index: s.index,
            ...(Number.isFinite(s.startedAt) ? { startedAt: s.startedAt } : {}),
            thinking: s.thinking,
            text: s.text,
            toolCalls: s.toolCalls.map(tc => ({ ...tc }))
          })),
          finalText,
          usage: { ...usage },
          lastInputTokens,
          lastCachedTokens,
          contextWindow,
          speedTps,
          touchedFiles: touch.touchedFiles,
          totalAdded: touch.totalAdded,
          totalRemoved: touch.totalRemoved,
          durationMs: Math.max(0, now() - startedAt)
        });
      } catch {}
    };

    const handleEvent = ev => {
      if (!ev || typeof ev !== 'object') return;
      const evType = typeof ev.type === 'string' ? ev.type : '';
      // Unknown structured events are not proof that startup is safe to retry.
      if (evType !== 'error' && evType !== 'warning') executionObserved = true;

      const evCtx = extractContextWindowFromEvent(ev);
      if (evCtx !== null) contextWindow = evCtx;

      if (evType === 'thread.started') {
        const tid = ev.thread_id || ev.threadId || ev.session_id || ev.sessionId || '';
        if (typeof tid === 'string' && isValidCodexSessionId(tid)) {
          threadId = tid.trim();
          resumeCommand = buildCodexResumeCommand({ binPath: cleanBin, fromPath, sessionId: threadId });
        }
        phase = 'thinking';
        emitUpdate(evType);
        return;
      }

      if (evType === 'turn.started' || evType === 'task_started') {
        phase = 'thinking';
        emitUpdate(evType);
        return;
      }

      if (evType === 'item.started') {
        const itemType = ev.item?.type || '';
        const itemId = ev.item?.id;
        if (itemId != null && !itemStarts.has(itemId)) itemStarts.set(itemId, now());
        if (itemType === 'reasoning') phase = 'thinking';
        else if (itemType && itemType !== 'agent_message') phase = 'tool';
        emitUpdate(evType);
        return;
      }

      if (evType === 'item.completed') {
        const item = ev.item && typeof ev.item === 'object' ? ev.item : ev;
        const itemType = typeof item.type === 'string' ? item.type : '';
        const itemStartedAt = itemStarts.get(item.id);
        itemStarts.delete(item.id);

        if (itemType === 'reasoning') {
          const text = extractItemText(item);
          if (text) {
            const prev = steps[steps.length - 1];
            const startNew = Boolean(prev && (prev.toolCalls.length > 0 || prev.text));
            const step = getOrCreateStep({ startNew, itemStartedAt });
            step.thinking = truncateText(
              step.thinking ? `${step.thinking}\n\n${text}` : text,
              MAX_THINKING_CHARS
            );
          }
          phase = 'thinking';
          emitUpdate(evType);
          return;
        }

        if (itemType === 'command_execution') {
          toolCounter += 1;
          const command = typeof item.command === 'string'
            ? item.command
            : (typeof item.cmd === 'string' ? item.cmd : '');
          const exitCode = Number.isInteger(item.exit_code)
            ? item.exit_code
            : (Number.isInteger(item.exitCode) ? item.exitCode : (item.status === 'failed' ? 1 : 0));
          const ok = item.status === 'failed' ? false : exitCode === 0;
          const durationMs = Math.max(0, Number(item.duration_ms ?? item.durationMs ?? 0) || 0);
          const rawOutput = item.aggregated_output ?? item.output ?? item.stdout ?? '';
          const summary = `exit ${exitCode} (${durationMs}ms)`;

          const prev = steps[steps.length - 1];
          const step = getOrCreateStep({ startNew: Boolean(prev && prev.text), itemStartedAt });
          step.toolCalls.push({
            id: String(item.id || `codex_cmd_${toolCounter}`),
            name: 'run_command',
            args: { command: truncateText(command, 4096) },
            ok,
            summary,
            output: truncateText(rawOutput, MAX_TOOL_OUTPUT_PREVIEW_CHARS),
            path: '',
            added: 0,
            removed: 0,
            durationMs
          });
          phase = 'tool';
          emitUpdate(evType);
          return;
        }

        if (itemType === 'file_change') {
          const changes = Array.isArray(item.changes) && item.changes.length > 0
            ? item.changes
            : (item.path ? [item] : []);
          const prev = steps[steps.length - 1];
          const step = getOrCreateStep({ startNew: Boolean(prev && prev.text), itemStartedAt });
          const itemOk = item.status !== 'failed';

          for (const change of changes) {
            if (!change || typeof change !== 'object') continue;
            toolCounter += 1;
            const relPath = normalizeRelativeFilePath(cwd, change.path || '');
            let added = Number(change.added ?? change.added_lines ?? change.addedLines);
            let removed = Number(change.removed ?? change.removed_lines ?? change.removedLines);
            const diffText = typeof change.diff === 'string'
              ? change.diff
              : (typeof item.diff === 'string' ? item.diff : '');
            if (!Number.isFinite(added) || !Number.isFinite(removed)) {
              const counted = countDiffLines(diffText);
              added = Number.isFinite(added) ? added : counted.added;
              removed = Number.isFinite(removed) ? removed : counted.removed;
            }
            added = Math.max(0, Math.floor(added || 0));
            removed = Math.max(0, Math.floor(removed || 0));
            const summary = `${relPath || 'file'} (+${added} -${removed})`;

            step.toolCalls.push({
              id: String(change.id || item.id || `codex_patch_${toolCounter}`),
              name: 'apply_patch',
              args: {
                path: relPath,
                ...(change.kind ? { kind: String(change.kind) } : {})
              },
              path: relPath,
              added,
              removed,
              ok: itemOk,
              summary,
              output: truncateText(diffText || summary, MAX_TOOL_OUTPUT_PREVIEW_CHARS),
              durationMs: Math.max(0, Number(item.duration_ms ?? item.durationMs ?? 0) || 0)
            });
            if (relPath) {
              recordTouched(relPath, added, removed);
            }
          }
          phase = 'tool';
          emitUpdate(evType);
          return;
        }

        if (itemType === 'agent_message') {
          const msgText = extractItemText(item);
          if (msgText) {
            finalText = msgText;
            const prev = steps[steps.length - 1];
            const step = getOrCreateStep({ startNew: Boolean(prev && prev.text), itemStartedAt });
            step.text = truncateText(msgText, MAX_STEP_TEXT_CHARS);
          }
          emitUpdate(evType);
          return;
        }

        if (itemType === 'error') {
          const msg = item.message || item.error?.message || (typeof item.error === 'string' ? item.error : '');
          // Codex emits non-fatal startup/config notices (e.g. unrecognized config.toml keys)
          // as item.completed { type: "error" } before executing the turn cleanly. Keep as a
          // warning instead of poisoning turnFailedError when turn.completed + exit 0 arrive.
          if (msg) nonFatalWarnings.push(String(msg));
          emitUpdate(evType);
          return;
        }

        // mcp_tool_call, web_search, or any other tool item
        if (itemType && itemType !== 'user_message') {
          toolCounter += 1;
          const toolName = itemType === 'mcp_tool_call'
            ? (item.server && item.tool ? `${item.server}/${item.tool}` : (item.tool || item.name || 'mcp_tool_call'))
            : (item.name || item.tool || itemType);
          const toolArgs = (item.arguments && typeof item.arguments === 'object')
            ? item.arguments
            : ((item.args && typeof item.args === 'object')
              ? item.args
              : (item.query ? { query: String(item.query) } : {}));
          const errMsg = item.error?.message || (typeof item.error === 'string' ? item.error : '');
          const ok = item.status !== 'failed' && !errMsg;
          const unwrapToolResult = res => {
            if (typeof res === 'string') return res;
            if (res && typeof res === 'object' && Array.isArray(res.content)) {
              const parts = res.content
                .map(part => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
                .filter(Boolean);
              if (parts.length > 0) return parts.join('\n');
            }
            return res !== undefined ? JSON.stringify(res) : '';
          };
          const rawOut = !ok
            ? (errMsg || 'Tool call failed')
            : (item.result !== undefined
              ? unwrapToolResult(item.result)
              : (item.output || item.text || ''));
          const summary = !ok
            ? truncateText(errMsg || 'Tool call failed', 200)
            : truncateText(item.summary || item.query || toolName, 200);

          const prev = steps[steps.length - 1];
          const step = getOrCreateStep({ startNew: Boolean(prev && prev.text), itemStartedAt });
          step.toolCalls.push({
            id: String(item.id || `codex_tool_${toolCounter}`),
            name: String(toolName),
            args: toolArgs,
            ok,
            summary,
            output: truncateText(rawOut, MAX_TOOL_OUTPUT_PREVIEW_CHARS),
            path: '',
            added: 0,
            removed: 0,
            durationMs: Math.max(0, Number(item.duration_ms ?? item.durationMs ?? 0) || 0)
          });
          phase = 'tool';
          emitUpdate(evType);
          return;
        }
      }

      if (evType === 'turn.completed') {
        const rawUsage = ev.usage || ev.token_usage || {};
        const inputTokens = Math.max(0, Number(rawUsage.input_tokens ?? rawUsage.inputTokens ?? 0) || 0);
        const cachedInputTokens = Math.max(0, Number(rawUsage.cached_input_tokens ?? rawUsage.cachedInputTokens ?? 0) || 0);
        const outputTokens = Math.max(0, Number(rawUsage.output_tokens ?? rawUsage.outputTokens ?? 0) || 0);
        const nextInput = usage.inputTokens + inputTokens;
        const nextCached = usage.cachedInputTokens + cachedInputTokens;
        const nextOutput = usage.outputTokens + outputTokens;
        const rawTotal = Number(rawUsage.total_tokens ?? rawUsage.totalTokens ?? 0) || (inputTokens + outputTokens);
        usage = {
          inputTokens: nextInput,
          cachedInputTokens: nextCached,
          outputTokens: nextOutput,
          totalTokens: usage.totalTokens + rawTotal
        };
        if (inputTokens > 0) {
          lastInputTokens = inputTokens;
          lastCachedTokens = cachedInputTokens;
        }
        const durationMs = Math.max(0, now() - startedAt);
        speedTps = durationMs > 0 && usage.outputTokens > 0
          ? Math.round((usage.outputTokens / (durationMs / 1000)) * 10) / 10
          : null;
        turnCompleted = true;
        phase = 'completed';
        emitUpdate(evType);
        return;
      }

      if (evType === 'turn.failed') {
        const errMsg = ev.error?.message || ev.message || (typeof ev.error === 'string' ? ev.error : 'Codex turn failed');
        turnFailedError = String(errMsg);
        phase = 'failed';
        emitUpdate(evType);
        return;
      }

      if (evType === 'error') {
        const errMsg = ev.error?.message || ev.message || (typeof ev.error === 'string' ? ev.error : 'Codex error');
        nonFatalWarnings.push(String(errMsg));
        emitUpdate(evType);
      }
    };

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };

    let child, terminateTree;
    try {
      ({ child, terminate: terminateTree } = spawnManagedProcess(cleanBin, args, {
        cwd,
        env: buildCodexChildEnv(env),
        stdio: ['pipe', 'pipe', 'pipe']
      }, spawnFn));
    } catch (err) {
      finish(makeCodedError(err?.code || 'codex-spawn-failed', `Failed to spawn Codex: ${err?.message || err}`));
      return;
    }

    const terminate = () => {
      if (settled || cleanup) return;
      clearTimeout(timer);
      cleanup = terminateTree().then(finishClose).catch(finish);
    };

    function onAbort() {
      aborted = true;
      terminate();
    }

    // 仅在正常退出时忽略 stdin 的 EPIPE，其他写入错误触发进程树清理。
    if (child.stdin) {
      child.stdin.on('error', err => {
        if (!stdinWriteError) stdinWriteError = err;
        if (err?.code !== 'EPIPE') {
          terminate();
        }
      });
      try {
        child.stdin.end(String(prompt), 'utf8', err => {
          if (err && !stdinWriteError) {
            stdinWriteError = err;
            if (err.code !== 'EPIPE') terminate();
          }
        });
      } catch (err) {
        if (!stdinWriteError) stdinWriteError = err;
        if (err?.code !== 'EPIPE') terminate();
      }
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          handleEvent(JSON.parse(line));
        } catch {
          // Ignore non-JSON log lines
        }
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      if (stderrText.length < MAX_STDERR_CHARS) {
        stderrText += chunk.slice(0, MAX_STDERR_CHARS - stderrText.length);
      }
    });

    child.once('error', err => {
      if (!cleanup) finish(makeCodedError(err?.code || 'codex-spawn-failed', `Codex process error: ${err?.message || err}`));
    });

    function finishClose(code) {
      const trailing = stdoutBuf.trim();
      if (trailing) {
        try {
          handleEvent(JSON.parse(trailing));
        } catch {}
      }

      const durationMs = Math.max(0, now() - startedAt);
      if (aborted) {
        finish(createAbortError(signal?.reason));
        return;
      }
      if (timedOut) {
        finish(makeCodedError('TIMEOUT', `Codex timed out after ${timeoutMs}ms`));
        return;
      }

      const exitCode = typeof code === 'number' ? code : 1;
      const diagnostics = [...nonFatalWarnings, ...stderrText.split(/\r?\n/)];
      if (code !== null && exitCode !== 0 && requestedContextWindow && !executionObserved
          && diagnostics.some(line => /\bmodel_context_window\b/i.test(line)
            && /unknown|unrecognized|unsupported|not supported|unexpected|not recognized/i.test(line))) {
        finish(makeCodedError('codex-exec-failed', 'Codex rejected model_context_window', { contextOverrideRejected: true }));
        return;
      }
      if (stdinWriteError && !(stdinWriteError.code === 'EPIPE' && exitCode === 0)) {
        finish(makeCodedError(
          stdinWriteError.code || 'STDIN_WRITE_ERROR',
          `Failed writing prompt to Codex stdin: ${stdinWriteError.message || stdinWriteError}`
        ));
        return;
      }

      const succeeded = exitCode === 0
        && !turnFailedError
        && (turnCompleted || Boolean(finalText.trim()) || nonFatalWarnings.length === 0);
      if (!succeeded) {
        const detail = turnFailedError
          || nonFatalWarnings[nonFatalWarnings.length - 1]
          || stderrText.trim()
          || `Codex exited with code ${exitCode}`;
        finish(makeCodedError('codex-exec-failed', truncateText(detail, 500), { exitCode }));
        return;
      }

      if (speedTps === null && durationMs > 0 && usage.outputTokens > 0) {
        speedTps = Math.round((usage.outputTokens / (durationMs / 1000)) * 10) / 10;
      }

      const touch = buildTouchedSummary();
      finish(null, {
        ok: true,
        threadId,
        resumeCommand,
        text: finalText.trim(),
        steps,
        usage,
        lastInputTokens,
        lastCachedTokens,
        contextWindow,
        speedTps,
        touchedFiles: touch.touchedFiles,
        totalAdded: touch.totalAdded,
        totalRemoved: touch.totalRemoved,
        warnings: nonFatalWarnings,
        durationMs
      });
    }

    child.once('close', code => {
      if (!cleanup) finishClose(code);
    });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    if (!cleanup && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
    }
  });
}
