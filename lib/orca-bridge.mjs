import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { resolveOrcaCliCandidates } from './acp-discovery.mjs';

const execFileAsync = promisify(execFile);

export const ORCA_STATUS_CACHE_TTL_MS = 120_000;
export const ORCA_STATUS_FAIL_CACHE_TTL_MS = 15_000;
export const ORCA_MODELS_CACHE_TTL_MS = 180_000;
export const ORCA_MODELS_FAIL_CACHE_TTL_MS = 15_000;

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const SUB_AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SEMVER_CAPTURE_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/;
const STATUS_TIMEOUT_MS = 4_000;
const INSTALLED_TIMEOUT_MS = 5_000;
const MODELS_TIMEOUT_MS = 12_000;
const MAX_BUFFER = 512 * 1024;
const MAX_MODEL_ID_LENGTH = 200;
const MAX_ERROR_LENGTH = 240;

let hostCache;
const modelsCache = new Map();

export function clearOrcaCaches() {
  hostCache = undefined;
  modelsCache.clear();
}

export function isValidOrcaSubAgentId(id) {
  return typeof id === 'string' && SUB_AGENT_ID_RE.test(id.trim()) && !CONTROL_CHARS.test(id);
}

export function isValidOrcaModelId(modelId) {
  return typeof modelId === 'string'
    && modelId.length <= MAX_MODEL_ID_LENGTH
    && Boolean(modelId.trim())
    && !modelId.trimStart().startsWith('-')
    && !CONTROL_CHARS.test(modelId);
}

function buildOrcaChildEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    if (key.toUpperCase() === 'NO_COLOR') continue;
    env[key] = String(value);
  }
  env.NO_COLOR = '1';
  return env;
}

function sanitizeOrcaError(err) {
  const raw = typeof err === 'string'
    ? err
    : (err?.stderr || err?.stdout || err?.message || '');
  const clean = String(raw || '')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\b(?:Bearer\s+)?(?:ya29\.|sk-|AIza)[A-Za-z0-9._-]{6,}/gi, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.slice(0, MAX_ERROR_LENGTH);
}

export function parseOrcaStatusOutput(rawStdout) {
  try {
    const parsed = JSON.parse(String(rawStdout || '').trim());
    const result = parsed?.result && typeof parsed.result === 'object' ? parsed.result : parsed;
    const runtime = result?.runtime && typeof result.runtime === 'object' ? result.runtime : {};
    const app = result?.app && typeof result.app === 'object' ? result.app : {};
    const runtimeReady = Boolean(
      parsed?.ok !== false
      && (runtime.reachable === true || runtime.state === 'ready' || runtime.connectionState === 'connected')
    );
    const version = typeof runtime.appVersion === 'string' && runtime.appVersion.trim()
      ? runtime.appVersion.trim()
      : (typeof app.version === 'string' ? app.version.trim() : '');
    return {
      ok: parsed?.ok !== false,
      runtimeReady,
      appRunning: Boolean(app.running),
      version
    };
  } catch {
    return null;
  }
}

export function parseOrcaInstalledOutput(rawStdout) {
  try {
    const parsed = JSON.parse(String(rawStdout || '').trim());
    const list = Array.isArray(parsed?.result?.agents)
      ? parsed.result.agents
      : (Array.isArray(parsed?.agents) ? parsed.agents : []);
    const seen = new Set();
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!isValidOrcaSubAgentId(id)) continue;
      const lower = id.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
      out.push({
        id,
        name,
        isDefault: Boolean(item.default || item.isDefault)
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function parseOrcaModelsOutput(rawStdout, fallbackSubAgentId = '') {
  try {
    const parsed = JSON.parse(String(rawStdout || '').trim());
    const result = parsed?.result && typeof parsed.result === 'object' ? parsed.result : parsed;
    const rawModels = Array.isArray(result?.models) ? result.models : [];
    const seen = new Set();
    const models = [];
    for (const item of rawModels) {
      if (!item) continue;
      const id = typeof item === 'string' ? item.trim() : String(item.id || item.model || '').trim();
      if (!isValidOrcaModelId(id) || seen.has(id)) continue;
      seen.add(id);
      const label = typeof item === 'object' && typeof item.label === 'string' && item.label.trim()
        ? item.label.trim()
        : (typeof item === 'object' && typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id);
      const rawEfforts = typeof item === 'object' && Array.isArray(item.efforts) ? item.efforts : [];
      const efforts = [];
      const seenEffort = new Set();
      for (const eff of rawEfforts) {
        const val = typeof eff === 'string' ? eff.trim() : String(eff?.value || eff?.reasoningEffort || '').trim();
        if (!val || val.toLowerCase() === 'default' || seenEffort.has(val)) continue;
        seenEffort.add(val);
        efforts.push(val);
      }
      models.push({
        id,
        model: id,
        label,
        isDefault: Boolean(typeof item === 'object' && item.isDefault),
        supportedReasoningEfforts: efforts
      });
    }
    return {
      ok: parsed?.ok !== false,
      subAgentId: typeof result?.agent === 'string' && result.agent.trim() ? result.agent.trim() : fallbackSubAgentId,
      origin: typeof result?.origin === 'string' ? result.origin.trim() : '',
      models
    };
  } catch {
    return null;
  }
}

async function runOrcaCommand(cmd, args, { env, execFileFn, timeout }) {
  // Strictly read-only: guard against ever invoking interactive commands like `orca open`.
  if (!Array.isArray(args) || args[0] === 'open') {
    throw new Error('Blocked non-read-only Orca command');
  }
  const res = await execFileFn(cmd, args, {
    shell: false,
    windowsHide: true,
    env,
    timeout,
    maxBuffer: MAX_BUFFER
  });
  return {
    stdout: typeof res === 'string' ? res : String(res?.stdout || ''),
    stderr: typeof res === 'string' ? '' : String(res?.stderr || '')
  };
}

function makeUnavailableHost() {
  return {
    available: false,
    path: '',
    version: '',
    runtimeReady: false,
    subAgents: [],
    subAgentIds: [],
    error: ''
  };
}

export async function detectOrcaHost({
  home = homedir(),
  env = process.env,
  force = false,
  platform = process.platform,
  execFileFn = execFileAsync,
  now = () => Date.now(),
  timeout = STATUS_TIMEOUT_MS
} = {}) {
  const cmds = resolveOrcaCliCandidates({ env, platform, home });
  const key = JSON.stringify([platform, cmds, env?.PATH ?? env?.Path ?? '']);
  if (!force && hostCache?.key === key && hostCache.execFileFn === execFileFn && now() < hostCache.expiresAt) {
    const cached = await hostCache.result;
    return {
      ...cached,
      subAgents: cached.subAgents.map(a => ({ ...a })),
      subAgentIds: [...cached.subAgentIds]
    };
  }

  const childEnv = buildOrcaChildEnv(env);
  const cache = { key, execFileFn, expiresAt: now() + ORCA_STATUS_CACHE_TTL_MS };
  cache.result = (async () => {
    for (const cmd of cmds) {
      try {
        const { stdout } = await runOrcaCommand(cmd, ['status', '--json'], {
          env: childEnv,
          execFileFn,
          timeout
        });
        const status = parseOrcaStatusOutput(stdout);
        if (!status) {
          cache.expiresAt = now() + ORCA_STATUS_FAIL_CACHE_TTL_MS;
          return {
            available: true,
            path: cmd,
            version: '',
            runtimeReady: false,
            subAgents: [],
            subAgentIds: [],
            error: ''
          };
        }
        if (!status.runtimeReady) {
          cache.expiresAt = now() + ORCA_STATUS_FAIL_CACHE_TTL_MS;
          return {
            available: true,
            path: cmd,
            version: status.version,
            runtimeReady: false,
            subAgents: [],
            subAgentIds: [],
            error: ''
          };
        }
        let subAgents = [];
        try {
          const installedRes = await runOrcaCommand(cmd, ['agent', 'installed', '--json'], {
            env: childEnv,
            execFileFn,
            timeout: Math.max(timeout, INSTALLED_TIMEOUT_MS)
          });
          subAgents = parseOrcaInstalledOutput(installedRes.stdout);
        } catch {
          subAgents = [];
        }
        return {
          available: true,
          path: cmd,
          version: status.version,
          runtimeReady: true,
          subAgents,
          subAgentIds: subAgents.map(a => a.id),
          error: ''
        };
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        // Command exists (not ENOENT) but status failed (for example, Orca daemon not running).
        // Probe --version in read-only mode without ever launching `orca open`.
        let version = '';
        let exists = false;
        try {
          const verRes = await runOrcaCommand(cmd, ['--version'], {
            env: childEnv,
            execFileFn,
            timeout: 2_000
          });
          exists = true;
          const m = SEMVER_CAPTURE_RE.exec(`${verRes.stdout}\n${verRes.stderr}`);
          if (m) version = m[1];
        } catch (verErr) {
          if (verErr?.code === 'ENOENT') continue;
          exists = Boolean(err?.stdout || err?.stderr || typeof err?.code === 'number');
        }
        if (exists) {
          cache.expiresAt = now() + ORCA_STATUS_FAIL_CACHE_TTL_MS;
          return {
            available: true,
            path: cmd,
            version,
            runtimeReady: false,
            subAgents: [],
            subAgentIds: [],
            error: sanitizeOrcaError(err)
          };
        }
      }
    }
    cache.expiresAt = now() + ORCA_STATUS_FAIL_CACHE_TTL_MS;
    return makeUnavailableHost();
  })();
  hostCache = cache;
  const resolved = await cache.result;
  return {
    ...resolved,
    subAgents: resolved.subAgents.map(a => ({ ...a })),
    subAgentIds: [...resolved.subAgentIds]
  };
}

export async function listOrcaAgentModels({
  subAgentId,
  home = homedir(),
  env = process.env,
  force = false,
  platform = process.platform,
  execFileFn = execFileAsync,
  now = () => Date.now(),
  timeout = MODELS_TIMEOUT_MS
} = {}) {
  const cleanSubAgent = typeof subAgentId === 'string' ? subAgentId.trim() : '';
  if (!isValidOrcaSubAgentId(cleanSubAgent)) {
    return {
      ok: false,
      available: false,
      runtimeReady: false,
      subAgentId: '',
      origin: '',
      models: [],
      error: 'Invalid Orca agent id'
    };
  }
  const host = await detectOrcaHost({ home, env, force, platform, execFileFn, now });
  if (!host.available || !host.runtimeReady || !host.path) {
    return {
      ok: false,
      available: host.available,
      runtimeReady: false,
      subAgentId: cleanSubAgent,
      origin: '',
      models: [],
      error: host.available ? 'Orca runtime is not running' : 'Orca CLI not detected'
    };
  }

  const cacheKey = JSON.stringify([platform, host.path, cleanSubAgent.toLowerCase()]);
  const cached = !force ? modelsCache.get(cacheKey) : null;
  if (cached && cached.execFileFn === execFileFn && now() < cached.expiresAt) {
    const value = await cached.result;
    return {
      ...value,
      models: value.models.map(item => ({
        ...item,
        supportedReasoningEfforts: [...(item.supportedReasoningEfforts || [])]
      }))
    };
  }

  const childEnv = buildOrcaChildEnv(env);
  const entry = { execFileFn, expiresAt: now() + ORCA_MODELS_CACHE_TTL_MS };
  entry.result = (async () => {
    try {
      const { stdout } = await runOrcaCommand(host.path, ['agent', 'models', '--agent', cleanSubAgent, '--json'], {
        env: childEnv,
        execFileFn,
        timeout
      });
      const parsed = parseOrcaModelsOutput(stdout, cleanSubAgent);
      if (!parsed || !parsed.ok) {
        entry.expiresAt = now() + ORCA_MODELS_FAIL_CACHE_TTL_MS;
        return {
          ok: false,
          available: true,
          runtimeReady: true,
          subAgentId: cleanSubAgent,
          origin: parsed?.origin || '',
          models: [],
          error: 'Failed to parse Orca agent models'
        };
      }
      if (parsed.models.length === 0) {
        entry.expiresAt = now() + ORCA_MODELS_FAIL_CACHE_TTL_MS;
      }
      return {
        ok: true,
        available: true,
        runtimeReady: true,
        subAgentId: parsed.subAgentId || cleanSubAgent,
        origin: parsed.origin,
        models: parsed.models,
        error: ''
      };
    } catch (err) {
      entry.expiresAt = now() + ORCA_MODELS_FAIL_CACHE_TTL_MS;
      return {
        ok: false,
        available: true,
        runtimeReady: true,
        subAgentId: cleanSubAgent,
        origin: '',
        models: [],
        error: sanitizeOrcaError(err)
      };
    }
  })();
  modelsCache.set(cacheKey, entry);
  const value = await entry.result;
  return {
    ...value,
    models: value.models.map(item => ({
      ...item,
      supportedReasoningEfforts: [...(item.supportedReasoningEfforts || [])]
    }))
  };
}
