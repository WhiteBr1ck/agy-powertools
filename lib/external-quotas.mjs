import { accessSync, constants as fsConstants, existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_GFLOW_TIMEOUT_MS = 30_000;
const DEFAULT_COLAB_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

function defaultIsExecutable(filePath, platform = process.platform) {
  try {
    accessSync(filePath, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveCliBinary(
  name,
  {
    env = process.env,
    platform = process.platform,
    home = homedir(),
    isExecutable = defaultIsExecutable
  } = {}
) {
  const rawPath = String(env?.PATH || env?.Path || '');
  const pathDirs = rawPath.split(delimiter).map(s => s.trim()).filter(Boolean);
  const fallbackDirs = platform === 'win32'
    ? [
        join(home, '.local', 'bin'),
        ...(env?.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'uv', 'bin'), join(env.LOCALAPPDATA, 'Programs', 'Python')] : [])
      ]
    : [
        join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin'
      ];

  const candidates = platform === 'win32'
    ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`]
    : [name];

  const seen = new Set();
  for (const dir of [...pathDirs, ...fallbackDirs]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    for (const file of candidates) {
      const full = join(dir, file);
      if (isExecutable(full, platform)) return full;
    }
  }
  return '';
}

export function runExternalCli(bin, args, { timeoutMs = 20_000, env = process.env } = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const childEnv = { ...env };
    delete childEnv.NODE_USE_ENV_PROXY;

    let child;
    try {
      child = spawn(bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
        windowsHide: true
      });
    } catch (error) {
      resolve({ stdout: '', stderr: String(error?.message || error), exitCode: -1, timedOut: false });
      return;
    }

    const finish = exitCode => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode, timedOut });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500).unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', chunk => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - stdout.length);
      }
    });
    child.stderr?.on('data', chunk => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8').slice(0, MAX_OUTPUT_BYTES - stderr.length);
      }
    });
    child.once('error', error => {
      stderr = stderr ? `${stderr}\n${error.message}` : String(error?.message || error);
      finish(-1);
    });
    child.once('close', code => {
      finish(typeof code === 'number' ? code : -1);
    });
  });
}

function summarizeError(stderr = '', stdout = '', fallback = 'Command failed') {
  const combined = `${stderr || ''}\n${stdout || ''}`
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const picked = combined.find(line => /error|warning|failed|expired|revoked|denied/i.test(line)) || combined[combined.length - 1];
  return (picked || fallback).slice(0, 220);
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {}
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {}
  }
  return null;
}

export function parseGflowCreditsOutput({ stdout = '', stderr = '', exitCode = 0, timedOut = false } = {}) {
  if (timedOut) {
    return {
      status: 'error',
      totalCredits: null,
      profiles: [],
      error: 'gflow timed out while fetching credits',
      hint: 'gflow credits list'
    };
  }

  const parsed = extractJsonObject(stdout);
  if (parsed && typeof parsed === 'object') {
    const rawProfiles = Array.isArray(parsed.profiles) ? parsed.profiles : [];
    const profiles = rawProfiles.map(item => ({
      profile: String(item?.profile || 'default'),
      isDefault: Boolean(item?.is_default),
      email: typeof item?.email === 'string' ? item.email : '',
      authenticated: Boolean(item?.authenticated),
      status: String(item?.status || (item?.authenticated ? 'ok' : 'unauthenticated')),
      credits: Number.isFinite(Number(item?.credits)) && item?.credits !== null ? Number(item.credits) : null,
      subscriptionCredits: Number.isFinite(Number(item?.subscription_credits)) && item?.subscription_credits !== null
        ? Number(item.subscription_credits)
        : null,
      tier: String(item?.user_paygate_tier || item?.service_tier || item?.sku || '').trim(),
      error: typeof item?.error === 'string' ? item.error : ''
    }));

    if (!profiles.length) {
      return {
        status: 'unauthenticated',
        totalCredits: null,
        profiles: [],
        error: '',
        hint: 'gflow auth login'
      };
    }

    const authenticatedProfiles = profiles.filter(p => p.authenticated || Number.isFinite(p.credits));
    if (!authenticatedProfiles.length) {
      return {
        status: 'unauthenticated',
        totalCredits: null,
        profiles,
        error: profiles[0]?.error || '',
        hint: 'gflow auth login'
      };
    }

    const totalCredits = Number.isFinite(Number(parsed.total_credits)) && parsed.total_credits !== null
      ? Number(parsed.total_credits)
      : authenticatedProfiles.reduce((sum, p) => sum + (Number.isFinite(p.credits) ? p.credits : 0), 0);

    return {
      status: 'ok',
      totalCredits,
      count: profiles.length,
      profiles,
      error: '',
      hint: ''
    };
  }

  const combined = `${stderr}\n${stdout}`;
  if (/not logged in|auth login|signed out|session.*expired|no profiles/i.test(combined)) {
    return {
      status: 'unauthenticated',
      totalCredits: null,
      profiles: [],
      error: summarizeError(stderr, stdout, 'Not authenticated'),
      hint: 'gflow auth login'
    };
  }

  return {
    status: 'error',
    totalCredits: null,
    profiles: [],
    error: summarizeError(stderr, stdout, exitCode === 0 ? 'Unexpected gflow output' : `gflow exited with code ${exitCode}`),
    hint: 'gflow credits list'
  };
}

export function parseColabUsageOutput({ stdout = '', stderr = '', exitCode = 0, timedOut = false } = {}) {
  if (timedOut) {
    return {
      status: 'error',
      balance: null,
      usageRateHourly: null,
      activeAssignments: null,
      error: 'colab timed out while fetching compute units',
      hint: 'colab usage'
    };
  }

  const combined = `${stdout}\n${stderr}`;
  if (/To authorize colab-cli|Enter the authorization code|No valid default credentials|EOF when reading a line/i.test(combined)) {
    return {
      status: 'unauthenticated',
      balance: null,
      usageRateHourly: null,
      activeAssignments: null,
      error: '',
      hint: 'colab usage'
    };
  }

  const balanceMatch = stdout.match(/Current balance:\s*([0-9]+(?:\.[0-9]+)?)\s*compute units/i);
  const rateMatch = stdout.match(/Usage rate:\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*hr/i);
  const assignMatch = stdout.match(/Active assignments:\s*([0-9]+)/i);

  if (balanceMatch) {
    return {
      status: 'ok',
      balance: Number(balanceMatch[1]),
      usageRateHourly: rateMatch ? Number(rateMatch[1]) : 0,
      activeAssignments: assignMatch ? Number(assignMatch[1]) : 0,
      error: '',
      hint: ''
    };
  }

  return {
    status: 'error',
    balance: null,
    usageRateHourly: null,
    activeAssignments: null,
    error: summarizeError(stderr, stdout, exitCode === 0 ? 'Unexpected colab usage output' : `colab exited with code ${exitCode}`),
    hint: 'colab usage'
  };
}

function defaultEntry(provider) {
  return {
    provider,
    installed: false,
    status: 'idle',
    fetchedAt: 0,
    error: '',
    hint: provider === 'gflow' ? 'gflow auth login' : 'colab usage',
    lastKnown: null
  };
}

export function createExternalQuotasStore({
  dataDir = '',
  home = homedir(),
  env = process.env,
  platform = process.platform,
  ttlMs = DEFAULT_TTL_MS,
  gflowTimeoutMs = DEFAULT_GFLOW_TIMEOUT_MS,
  colabTimeoutMs = DEFAULT_COLAB_TIMEOUT_MS,
  resolveBin = (name) => resolveCliBinary(name, { home, env, platform }),
  runCommand = (bin, args, opts) => runExternalCli(bin, args, { env, ...opts }),
  now = () => Date.now()
} = {}) {
  const cachePath = dataDir ? join(dataDir, 'external-quotas.json') : '';
  const state = {
    updatedAt: 0,
    gflow: defaultEntry('gflow'),
    colab: defaultEntry('colab')
  };

  if (cachePath && existsSync(cachePath)) {
    try {
      const saved = JSON.parse(readFileSync(cachePath, 'utf8'));
      if (saved?.gflow && typeof saved.gflow === 'object') {
        state.gflow = { ...state.gflow, ...saved.gflow };
      }
      if (saved?.colab && typeof saved.colab === 'object') {
        state.colab = { ...state.colab, ...saved.colab };
      }
      if (Number.isFinite(saved?.updatedAt)) state.updatedAt = saved.updatedAt;
    } catch {}
  }

  const inFlight = { gflow: null, colab: null };

  function persist() {
    if (!cachePath) return;
    try {
      atomicWriteJson(cachePath, {
        updatedAt: state.updatedAt,
        gflow: state.gflow,
        colab: state.colab
      });
    } catch {}
  }

  function snapshot() {
    return {
      updatedAt: state.updatedAt,
      gflow: {
        ...state.gflow,
        profiles: Array.isArray(state.gflow.profiles) ? state.gflow.profiles.map(p => ({ ...p })) : []
      },
      colab: { ...state.colab }
    };
  }

  function isStale(entry) {
    if (!entry.fetchedAt) return true;
    return now() - entry.fetchedAt >= ttlMs;
  }

  async function readProvider(key, { force = false } = {}) {
    if (inFlight[key]) return inFlight[key];
    if (!force && !isStale(state[key]) && state[key].status === 'ok') {
      return state[key];
    }

    const bin = resolveBin(key);
    if (!bin) {
      const ts = now();
      state[key] = {
        ...state[key],
        installed: false,
        status: 'not_installed',
        fetchedAt: ts,
        error: '',
        hint: key === 'gflow' ? 'uv tool install gflow-cli' : 'uv tool install google-colab-cli'
      };
      state.updatedAt = ts;
      persist();
      return state[key];
    }

    const job = (async () => {
      try {
        const res = key === 'gflow'
          ? await runCommand(bin, ['credits', 'list', '--json'], { timeoutMs: gflowTimeoutMs })
          : await runCommand(bin, ['usage'], { timeoutMs: colabTimeoutMs });
        const parsed = key === 'gflow'
          ? parseGflowCreditsOutput(res)
          : parseColabUsageOutput(res);
        const ts = now();
        const prevLastKnown = state[key].lastKnown || (state[key].status === 'ok' ? {
          fetchedAt: state[key].fetchedAt,
          ...(key === 'gflow'
            ? { totalCredits: state[key].totalCredits, profiles: state[key].profiles }
            : { balance: state[key].balance, usageRateHourly: state[key].usageRateHourly, activeAssignments: state[key].activeAssignments })
        } : null);

        state[key] = {
          ...state[key],
          ...parsed,
          installed: true,
          fetchedAt: ts,
          lastKnown: parsed.status === 'ok'
            ? {
                fetchedAt: ts,
                ...(key === 'gflow'
                  ? { totalCredits: parsed.totalCredits, profiles: parsed.profiles }
                  : { balance: parsed.balance, usageRateHourly: parsed.usageRateHourly, activeAssignments: parsed.activeAssignments })
              }
            : prevLastKnown
        };
        state.updatedAt = ts;
        persist();
        return state[key];
      } catch (error) {
        const ts = now();
        state[key] = {
          ...state[key],
          installed: true,
          status: 'error',
          fetchedAt: ts,
          error: String(error?.message || error).slice(0, 220)
        };
        state.updatedAt = ts;
        persist();
        return state[key];
      } finally {
        inFlight[key] = null;
      }
    })();

    inFlight[key] = job;
    return job;
  }

  async function read({ target = 'all', force = false } = {}) {
    if (target === 'gflow') {
      await readProvider('gflow', { force });
    } else if (target === 'colab') {
      await readProvider('colab', { force });
    } else {
      await Promise.all([
        readProvider('gflow', { force }),
        readProvider('colab', { force })
      ]);
    }
    return snapshot();
  }

  return {
    read,
    snapshot
  };
}
