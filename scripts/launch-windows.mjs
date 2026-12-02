#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEBUG_FLAG, resolveAntigravityExecutable } from '../lib/launcher.mjs';
import { chromiumProxyArgs, DEFAULT_PROXY_BYPASS, maskProxyUrl, normalizeProxyUrl, proxySpecFromSettings } from '../lib/proxy.mjs';
import { ensureProxyRouterSync, readProxyRouterState } from '../lib/proxy-router.mjs';
import { createSettingsStore } from '../lib/settings.mjs';

const SCRUB_ENV_EXACT = new Set([
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'NODE_USE_ENV_PROXY',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'AGY_POWERTOOLS_VERSION'
]);
const SCRUB_ENV_PREFIXES = [
  'ANTIGRAVITY_SIDECAR_',
  'AGY_PROXY_',
  'AGY_RELAUNCH_',
  'AGY_ONBOARDING_'
];
const CLEAR_PROXY_ENV_UPPER = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'AGY_POWERTOOLS_PROXY_SPEC'
]);
const PROXY_URL_ENV_KEYS = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy'
]);

function resolveEffectiveWindowsProxyTarget(spec, { dataDir, routerUrl = '' } = {}) {
  if (!spec?.enabled || !spec?.url) {
    return { effectiveUrl: '', routerUrl: '', routerPending: false };
  }
  if (!spec.usesRouter) {
    return { effectiveUrl: spec.url, routerUrl: '', routerPending: false };
  }
  const explicit = typeof routerUrl === 'string' ? routerUrl.trim() : '';
  if (explicit) {
    const normalized = normalizeProxyUrl(explicit) || explicit;
    return { effectiveUrl: normalized, routerUrl: normalized, routerPending: false };
  }
  const existing = dataDir ? readProxyRouterState(dataDir) : null;
  if (existing?.url) {
    return { effectiveUrl: existing.url, routerUrl: existing.url, routerPending: false };
  }
  return { effectiveUrl: 'http://127.0.0.1:0', routerUrl: 'http://127.0.0.1:0', routerPending: true };
}

function buildWindowsChromiumProxyArgs(spec, target) {
  if (!spec?.enabled || !spec?.url) return [];
  if (spec.usesRouter && target?.routerPending) {
    return [
      '--proxy-server=http://127.0.0.1:0',
      '--proxy-bypass-list=localhost;127.0.0.1;[::1]'
    ];
  }
  return chromiumProxyArgs(spec, spec.usesRouter ? { routerUrl: target?.routerUrl } : undefined);
}

export function buildWindowsProxyEnv(spec, { routerUrl } = {}) {
  if (!spec?.enabled) return {};
  const proxyUrl = spec.usesRouter ? (routerUrl || spec.routerUrl || '') : spec.url;
  if (!proxyUrl) return {};
  const bypass = spec.usesRouter ? DEFAULT_PROXY_BYPASS : spec.bypass;
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    NO_PROXY: bypass,
    no_proxy: bypass,
    AGY_POWERTOOLS_PROXY_SPEC: spec.specKey,
    ...(spec.forceHttp1 ? { GODEBUG: 'http2client=0' } : {})
  };
}

export function buildWindowsTargetEnv(baseEnv = process.env, spec = { enabled: false }, opts = {}) {
  const env = { ...(baseEnv || {}) };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (SCRUB_ENV_EXACT.has(upper) || SCRUB_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))) {
      delete env[key];
    }
  }

  const effectiveUrl = spec?.usesRouter ? (opts?.routerUrl || spec?.routerUrl || '') : spec?.url;
  if (spec?.enabled && effectiveUrl) {
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase();
      if (CLEAR_PROXY_ENV_UPPER.has(upper) || (spec.forceHttp1 && upper === 'GODEBUG')) {
        delete env[key];
      }
    }
    const proxyEnv = buildWindowsProxyEnv(spec, opts);
    for (const [key, value] of Object.entries(proxyEnv)) {
      env[key] = value;
    }
    if (!spec.forceHttp1) {
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === 'GODEBUG' && env[key] === 'http2client=0') {
          delete env[key];
        }
      }
    }
    return env;
  }

  const hasPluginProxySpec = Object.keys(env).some(
    key => key.toUpperCase() === 'AGY_POWERTOOLS_PROXY_SPEC' && Boolean(env[key])
  );
  if (hasPluginProxySpec) {
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase();
      if (CLEAR_PROXY_ENV_UPPER.has(upper) || (upper === 'GODEBUG' && env[key] === 'http2client=0')) {
        delete env[key];
      }
    }
  }
  return env;
}

export function buildWindowsDirectLaunchPlan({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  execPath = process.execPath,
  dataDir,
  settings,
  targetExe,
  resolveExecutable,
  extraArgs = [],
  routerUrl = ''
} = {}) {
  if (platform !== 'win32') {
    throw new Error('This launcher requires Windows.');
  }

  let exe = '';
  if (typeof targetExe === 'string' && targetExe.trim()) {
    exe = targetExe.trim();
  } else if (typeof resolveExecutable === 'function') {
    exe = resolveExecutable({ platform, env, home, execPath }) || '';
  } else {
    exe = resolveAntigravityExecutable({ platform, env, home, execPath }) || '';
  }
  if (exe && /\.(?:lnk|mjs|cmd|bat|vbs|ps1)$/i.test(exe)) {
    exe = '';
  }
  if (!exe) {
    throw new Error('Antigravity.exe was not found in standard installation directories.');
  }

  const resolvedDataDir = dataDir || join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
  const liveSettings = settings && typeof settings === 'object'
    ? settings
    : createSettingsStore(resolvedDataDir).get();
  const spec = proxySpecFromSettings(liveSettings);
  const proxyTarget = resolveEffectiveWindowsProxyTarget(spec, { dataDir: resolvedDataDir, routerUrl });
  const proxyEnv = buildWindowsProxyEnv(spec, { routerUrl: proxyTarget.routerUrl });
  const targetEnv = buildWindowsTargetEnv(env, spec, { routerUrl: proxyTarget.routerUrl });
  const forwardedArgs = (Array.isArray(extraArgs) ? extraArgs : [])
    .filter(arg => typeof arg === 'string' && arg.length > 0);
  const appArgs = [DEBUG_FLAG, ...buildWindowsChromiumProxyArgs(spec, proxyTarget), ...forwardedArgs];

  return {
    command: exe,
    exe,
    cwd: dirname(exe),
    dataDir: resolvedDataDir,
    proxy: {
      enabled: spec.enabled,
      url: spec.url,
      effectiveUrl: proxyTarget.effectiveUrl,
      displayUrl: spec.displayUrl,
      ruleMode: spec.ruleMode,
      bypass: spec.bypass,
      allowlist: spec.allowlist,
      usesRouter: spec.usesRouter,
      routerUrl: proxyTarget.routerUrl,
      routerPending: proxyTarget.routerPending,
      forceHttp1: spec.forceHttp1,
      specKey: spec.specKey
    },
    proxyEnv,
    env: targetEnv,
    args: appArgs,
    appArgs
  };
}

export function sanitizeWindowsLaunchPlanForOutput(plan) {
  const safeProxyEnv = {};
  const rawUrl = plan?.proxy?.url || '';
  const displayUrl = plan?.proxy?.displayUrl || (rawUrl ? maskProxyUrl(rawUrl) : '');
  for (const [key, value] of Object.entries(plan?.proxyEnv || {})) {
    if (PROXY_URL_ENV_KEYS.has(key)) {
      safeProxyEnv[key] = maskProxyUrl(value);
    } else if (key === 'AGY_POWERTOOLS_PROXY_SPEC') {
      safeProxyEnv[key] = rawUrl && displayUrl && rawUrl !== displayUrl
        ? String(value).replaceAll(rawUrl, displayUrl)
        : value;
    } else {
      safeProxyEnv[key] = value;
    }
  }
  const safeArgs = [...(plan?.args || plan?.appArgs || [])];
  return {
    command: plan.command,
    exe: plan.exe,
    cwd: plan.cwd,
    dataDir: plan.dataDir,
    proxy: {
      enabled: Boolean(plan?.proxy?.enabled),
      displayUrl,
      ruleMode: plan?.proxy?.ruleMode || 'bypass',
      bypass: plan?.proxy?.bypass || '',
      allowlist: plan?.proxy?.allowlist ?? '*',
      usesRouter: Boolean(plan?.proxy?.usesRouter),
      ...(plan?.proxy?.usesRouter ? {
        routerUrl: plan?.proxy?.routerUrl || '',
        routerPending: Boolean(plan?.proxy?.routerPending)
      } : {}),
      forceHttp1: Boolean(plan?.proxy?.forceHttp1)
    },
    proxyEnv: safeProxyEnv,
    args: safeArgs,
    appArgs: [...safeArgs]
  };
}

export { sanitizeWindowsLaunchPlanForOutput as sanitizeLaunchPlanForOutput };

export function launchWindowsDirect({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  execPath = process.execPath,
  dataDir,
  settings,
  targetExe,
  resolveExecutable,
  extraArgs = [],
  dryRun = false,
  routerUrl = '',
  pluginDir = '',
  ensureRouter = ensureProxyRouterSync,
  spawnProcess = spawn
} = {}) {
  let plan = buildWindowsDirectLaunchPlan({
    platform,
    env,
    home,
    execPath,
    dataDir,
    settings,
    targetExe,
    resolveExecutable,
    extraArgs,
    routerUrl
  });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      launched: false,
      pid: null,
      command: plan.command,
      args: plan.args,
      plan
    };
  }

  if (plan.proxy.usesRouter && !routerUrl) {
    const resolvedPluginDir = pluginDir || dirname(dirname(fileURLToPath(import.meta.url)));
    const router = ensureRouter({ dataDir: plan.dataDir, pluginDir: resolvedPluginDir, execPath, env });
    if (!router?.ok || !router?.url) {
      const detail = String(router?.error || router?.reason || '').trim();
      throw new Error(detail ? `Failed to start local proxy router: ${detail}` : 'Failed to start local proxy router.');
    }
    plan = buildWindowsDirectLaunchPlan({
      platform,
      env,
      home,
      execPath,
      dataDir: plan.dataDir,
      settings,
      targetExe: plan.exe,
      resolveExecutable,
      extraArgs,
      routerUrl: router.url
    });
  }

  let child;
  try {
    child = spawnProcess(plan.command, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
  } catch (error) {
    const detail = String(error?.message || '').trim();
    throw new Error(detail ? `Windows could not launch Antigravity.exe: ${detail}` : 'Windows could not launch Antigravity.exe.');
  }
  child?.on?.('error', () => {});
  child?.unref?.();

  return {
    ok: true,
    dryRun: false,
    launched: true,
    pid: child?.pid ?? null,
    command: plan.command,
    args: plan.args,
    plan
  };
}

export function parseWindowsLaunchCliArgs(argv = process.argv.slice(2)) {
  const result = {
    dryRun: false,
    json: false,
    help: false,
    dataDir: '',
    extraArgs: []
  };
  let passthrough = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (passthrough) {
      if (arg) result.extraArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      passthrough = true;
      continue;
    }
    if (arg === '--dry-run') {
      result.dryRun = true;
      continue;
    }
    if (arg === '--json') {
      result.json = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      result.help = true;
      continue;
    }
    if (arg === '--data-dir') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --data-dir');
      result.dataDir = next;
      continue;
    }
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length);
      if (!val) throw new Error('Missing value for --data-dir');
      result.dataDir = val;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (arg) result.extraArgs.push(arg);
  }
  return result;
}

function isSameModulePath(a, b) {
  if (!a || !b) return false;
  let ra = resolve(a);
  let rb = resolve(b);
  try { ra = realpathSync(ra); } catch {}
  try { rb = realpathSync(rb); } catch {}
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

if (isSameModulePath(process.argv[1], fileURLToPath(import.meta.url))) {
  let wantsJson = process.argv.includes('--json');
  try {
    const cli = parseWindowsLaunchCliArgs(process.argv.slice(2));
    wantsJson = cli.json;
    if (cli.help) {
      console.log('Usage: node launch-windows.mjs [--dry-run] [--json] [--data-dir <dir>] [-- <app args...>]');
    } else {
      const outcome = launchWindowsDirect({
        dataDir: cli.dataDir || undefined,
        extraArgs: cli.extraArgs,
        dryRun: cli.dryRun
      });
      const safePlan = sanitizeWindowsLaunchPlanForOutput(outcome.plan);
      if (cli.json) {
        console.log(JSON.stringify({
          ok: outcome.ok,
          dryRun: outcome.dryRun,
          launched: outcome.launched,
          pid: outcome.pid,
          plan: safePlan
        }, null, 2));
      } else if (cli.dryRun) {
        console.log(`Command: "${safePlan.command}" ${safePlan.args.join(' ')}`);
        console.log(`Executable: ${safePlan.exe}`);
        console.log(`Proxy: ${safePlan.proxy.enabled ? safePlan.proxy.displayUrl : 'disabled'}`);
      }
    }
  } catch (error) {
    if (wantsJson) {
      console.error(JSON.stringify({ ok: false, error: error.message }));
    } else {
      console.error(error.message);
    }
    process.exitCode = 1;
  }
}
