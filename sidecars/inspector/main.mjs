import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAppDataDir, listRecentConversations, resolveConversationId, parseSessionData, exportTranscript } from '../../lib/session-parser.mjs';
import { startNativeIntegration } from '../../lib/native-host.mjs';
import { serveRuntime } from '../../lib/runtime-control.mjs';
import { installationPaths } from '../../lib/lifecycle.mjs';
import { createSettingsStore, DEFAULT_SETTINGS } from '../../lib/settings.mjs';
import { createExchangeRateStore } from '../../lib/pricing.mjs';
import { configureLaunchers, createColdStartRelaunchCoordinator, isRemoteSshEnvironment, manualLaunchCommand, maybePromptPostUpdateRelaunch, recordDebugPortReady, recordProxyReady, resetProxyAutoRelaunchCircuit, scheduleRelaunchWithDebugPort, verifyRelaunchStarted } from '../../lib/launcher.mjs';
import { checkProxyPortOpen, inspectProxyRuntime, proxySpecFromSettings } from '../../lib/proxy.mjs';
import { ensureProxyRouter, probeProxyRouter, readProxyRouterState, reloadProxyRouter, stopProxyRouter } from '../../lib/proxy-router.mjs';
import { startSidecarWebUi } from '../../lib/sidecar-ui.mjs';
import { checkForUpdates } from '../../lib/updates.mjs';
import { startUpdate, updateStatus } from '../../lib/update-manager.mjs';

export function needsBootProxyRelaunch(runtime) {
  return Boolean(
    runtime?.configured && (
      runtime.reason === 'not-applied' ||
      (!runtime.managedByPowertools && runtime.reason === 'config-changed')
    )
  );
}

export function parseLoopbackRouterPort(rawUrl = '') {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'http:') return 0;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return 0;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
  } catch {
    return 0;
  }
}

export function createProxyRouterInPlaceRecovery({
  dataDir,
  execPath = process.execPath,
  readState = readProxyRouterState,
  probe = probeProxyRouter,
  ensure = ensureProxyRouter,
  onRecovered
} = {}) {
  const attemptedPorts = new Set();
  const inFlightByPort = new Map();

  const inspectRouter = async runtime => {
    const state = readState(dataDir);
    const probed = state ? await Promise.resolve(probe(state)).catch(() => null) : null;
    const running = Boolean(probed?.ok);
    const routerUrl = probed?.url || state?.url || '';
    const portMatch = !runtime?.routerActive || !runtime?.activeUrl || !routerUrl
      ? running
      : runtime.activeUrl === routerUrl;
    return {
      running,
      healthy: running && portMatch,
      portMatch,
      pid: probed?.pid || state?.pid || null,
      port: probed?.port || state?.port || null,
      url: routerUrl,
      ruleMode: probed?.ruleMode || '',
      allowlist: probed?.allowlist ?? '',
      displayUpstream: probed?.displayUpstream || '',
      reloadedAt: probed?.reloadedAt || 0
    };
  };

  const checkOrRecover = async runtime => {
    if (!runtime || (!runtime.usesLocalRouter && !runtime.routerActive)) {
      return { healthy: true, recovered: false, router: null };
    }
    const router = await inspectRouter(runtime);
    if (router.healthy || runtime.reason !== 'active' || !runtime.routerActive) {
      return { healthy: router.healthy, recovered: false, router };
    }
    const port = parseLoopbackRouterPort(runtime.activeUrl);
    if (!port) {
      return { healthy: false, recovered: false, router };
    }
    if (inFlightByPort.has(port)) {
      return inFlightByPort.get(port);
    }
    if (attemptedPorts.has(port)) {
      return { healthy: false, recovered: false, router };
    }
    attemptedPorts.add(port);
    const job = (async () => {
      const ensured = await Promise.resolve(
        ensure({ dataDir, execPath, preferredPort: port, strictPort: true })
      ).catch(err => ({ ok: false, error: err?.message || 'router-start-failed' }));
      if (ensured?.ok && (ensured.port === port || ensured.url === runtime.activeUrl)) {
        const refreshed = await inspectRouter(runtime);
        if (refreshed.healthy) {
          try { onRecovered?.(); } catch {}
          return { healthy: true, recovered: true, router: refreshed };
        }
        return { healthy: false, recovered: false, router: refreshed };
      }
      return { healthy: false, recovered: false, router };
    })().finally(() => {
      inFlightByPort.delete(port);
    });
    inFlightByPort.set(port, job);
    return job;
  };

  return { checkOrRecover };
}

export { getAppDataDir, listRecentConversations, resolveConversationId, parseSessionData, exportTranscript };

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const norm = p => {
    let resolved = p;
    try { resolved = realpathSync(p); } catch {}
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(fileURLToPath(import.meta.url)) === norm(process.argv[1]);
})();

if (isDirectRun) {
  const paths = installationPaths();
  const settings = createSettingsStore(paths.data);
  const fxStore = createExchangeRateStore(paths.data, { home: paths.home, env: process.env });
  const initCurrency = settings.get().currency;
  if (initCurrency && initCurrency !== 'USD') void fxStore.refresh({ currency: initCurrency }).catch(() => {});
  const remoteSsh = isRemoteSshEnvironment();
  let missingPortPolls = 0, shortcutsHealed = false, everConnectedDebugPort = false;
  const relaunchCoordinator = createColdStartRelaunchCoordinator({
    dataDir: paths.data,
    home: paths.home,
    checkPort: checkProxyPortOpen
  });
  // Cold-start proxy auto-relaunch (non-TUN mode): runs locally before renderer/network mount,
  // with short retries if the local proxy client is still starting up on boot.
  const proxyRetryTimers = [];
  let deferredProxyAfterDebugPort = false;
  let bootProxyLastReason = '';
  const routerRecovery = createProxyRouterInPlaceRecovery({
    dataDir: paths.data,
    execPath: process.execPath,
    onRecovered: () => {
      try { recordProxyReady({ dataDir: paths.data }); } catch {}
    }
  });
  const attemptBootProxy = async (attempt = 0) => {
    if (remoteSsh || relaunchCoordinator.isScheduled()) return;
    const cur = settings.get();
    const runtime = inspectProxyRuntime(cur, process.env);
    if (cur.enabled === false || !needsBootProxyRelaunch(runtime)) return;
    const res = await relaunchCoordinator.attemptProxy({
      enabled: cur.enabled !== false,
      proxyEnabled: cur.proxyEnabled,
      proxyUrl: cur.proxyUrl,
      runtimeProxyReason: runtime.reason,
      runtimeProxyManaged: runtime.managedByPowertools
    }).catch(() => null);
    if (res?.reason && res.reason !== 'probe-in-flight') bootProxyLastReason = res.reason;
    if (res?.reason === 'proxy-unreachable' && attempt < 2 && !relaunchCoordinator.isScheduled()) {
      const t = setTimeout(() => { void attemptBootProxy(attempt + 1); }, attempt === 0 ? 4000 : 10000);
      t.unref?.();
      proxyRetryTimers.push(t);
    }
  };
  const scheduleHealLaunchers = () => {
    if (shortcutsHealed) return;
    shortcutsHealed = true;
    const run = () => {
      if (relaunchCoordinator.isScheduled()) return;
      if (relaunchCoordinator.isProxyProbeInFlight()) {
        const waitTimer = setTimeout(run, 250);
        waitTimer.unref?.();
        return;
      }
      try { configureLaunchers({ home: paths.home, dataDir: paths.data }); } catch {}
    };
    const t = setTimeout(run, 0);
    t.unref?.();
  };
  if (!remoteSsh) {
    const bootSettings = settings.get();
    const bootProxy = inspectProxyRuntime(bootSettings, process.env);
    if (bootProxy.reason === 'active' && !bootProxy.routerActive) {
      try { recordProxyReady({ dataDir: paths.data }); } catch {}
    } else if (bootProxy.reason === 'active' && bootProxy.routerActive) {
      void routerRecovery.checkOrRecover(bootProxy).then(res => {
        if (res.healthy) {
          try { recordProxyReady({ dataDir: paths.data }); } catch {}
        }
      });
    } else if (bootSettings.enabled !== false && needsBootProxyRelaunch(bootProxy)) {
      void attemptBootProxy(0);
    }
  }
  const stop = startNativeIntegration({
    parseSessionData,
    dataDir: paths.data,
    fxStore,
    home: paths.home,
    onDebugPortReady() {
      const wasConnected = everConnectedDebugPort;
      everConnectedDebugPort = true;
      missingPortPolls = 0;
      const cur = !remoteSsh ? settings.get() : null;
      const runtime = cur ? inspectProxyRuntime(cur, process.env) : null;
      const needsProxy = Boolean(runtime && needsBootProxyRelaunch(runtime));
      if (!wasConnected) {
        try { recordDebugPortReady({ dataDir: paths.data, preserveBlocked: needsProxy }); } catch {}
      }
      if (!remoteSsh && runtime?.reason === 'active' && runtime?.routerActive) {
        void routerRecovery.checkOrRecover(runtime).then(res => {
          if (res.healthy) {
            try { recordProxyReady({ dataDir: paths.data }); } catch {}
          }
        });
      }
      if (
        !remoteSsh &&
        !deferredProxyAfterDebugPort &&
        !relaunchCoordinator.isScheduled() &&
        bootProxyLastReason !== 'relaunch-blocked' &&
        bootProxyLastReason !== 'circuit-open' &&
        cur?.enabled !== false &&
        needsProxy
      ) {
        deferredProxyAfterDebugPort = true;
        const t = setTimeout(() => { void attemptBootProxy(0); }, 0);
        t.unref?.();
        proxyRetryTimers.push(t);
      }
    },
    onMissingDebugPort() {
      if (remoteSsh || everConnectedDebugPort) return;
      missingPortPolls++;
      scheduleHealLaunchers();
      const current = settings.get();
      if (current.enabled !== false && missingPortPolls >= 2) {
        if (process.platform === 'darwin' && current.macAutoRelaunch !== false) {
          const autoRes = relaunchCoordinator.attemptMac({
            enabled: current.enabled !== false,
            macAutoRelaunch: current.macAutoRelaunch !== false
          });
          if (autoRes.relaunched || autoRes.reason === 'already-attempted-session' || autoRes.reason === 'cooldown' || autoRes.reason === 'deferred-for-proxy-probe') return;
        }
        maybePromptPostUpdateRelaunch({
          dataDir: paths.data,
          installDir: paths.installed,
          language: current.language || DEFAULT_SETTINGS.language,
          home: paths.home
        });
      }
    }
  });
  const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  const closeWebUi = await startSidecarWebUi({
    version,
    getStatus: async () => {
      const current = settings.get();
      const health = await stop.health();
      let proxy = remoteSsh ? null : inspectProxyRuntime(current, process.env);
      if (proxy && (proxy.usesLocalRouter || proxy.routerActive)) {
        const check = await routerRecovery.checkOrRecover(proxy);
        const router = check.router;
        const routerDown = Boolean(proxy.reason === 'active' && proxy.routerActive && router && !router.healthy);
        proxy = {
          ...proxy,
          ...(routerDown ? { active: false, mismatch: true, reason: 'router-down' } : {}),
          ...(router ? { router } : {})
        };
      }
      return {
        healthy: health.healthy,
        compatibilityError: health.compatibilityError || '',
        clientVersion: health.clientVersion || '',
        connected: Boolean(health.connected),
        enabled: current.enabled !== false,
        language: current.language || DEFAULT_SETTINGS.language,
        platform: process.platform,
        macAutoRelaunch: current.macAutoRelaunch !== false,
        mode: remoteSsh ? 'ssh-remote' : 'local',
        manualCommand: remoteSsh ? '' : manualLaunchCommand({ home: paths.home }),
        proxy,
        update: updateStatus(paths.home, version)
      };
    },
    onRelaunch: async () => {
      if (remoteSsh) return { scheduled: false, reason: 'ssh-remote' };
      const current = settings.get();
      const spec = proxySpecFromSettings(current);
      let routerUrl = '';
      if (spec.usesRouter) {
        const ensured = await ensureProxyRouter({ dataDir: paths.data, execPath: process.execPath }).catch(err => ({ ok: false, error: err?.message }));
        if (!ensured?.ok || !ensured?.url) {
          return { scheduled: false, reason: ensured?.reason || 'router-start-failed', error: ensured?.error || '' };
        }
        routerUrl = ensured.url;
      }
      try { resetProxyAutoRelaunchCircuit(paths.data); } catch {}
      const scheduled = scheduleRelaunchWithDebugPort({
        dataDir: paths.data,
        home: paths.home,
        ...(routerUrl ? { proxy: { ...current, routerUrl } } : {})
      });
      const verified = await verifyRelaunchStarted(scheduled, { dataDir: paths.data });
      if (verified?.scheduled && !spec.usesRouter) {
        await stopProxyRouter(paths.data).catch(() => {});
      }
      return verified;
    },
    onSetSettings: patch => {
      const prev = settings.get();
      const nextPatch = patch && typeof patch === 'object' && !Array.isArray(patch) ? { ...patch } : patch;
      if (
        Object.hasOwn(DEFAULT_SETTINGS, 'betaSidebarTitleTranslateSince') &&
        nextPatch &&
        nextPatch.betaSidebarTitleTranslate === true &&
        !prev.betaSidebarTitleTranslate &&
        !(Number(nextPatch.betaSidebarTitleTranslateSince) > 0)
      ) {
        nextPatch.betaSidebarTitleTranslateSince = Date.now();
      }
      const next = settings.set(nextPatch);
      if (
        prev.proxyEnabled !== next.proxyEnabled ||
        prev.proxyUrl !== next.proxyUrl ||
        prev.proxyRuleMode !== next.proxyRuleMode ||
        prev.proxyBypass !== next.proxyBypass ||
        prev.proxyAllowlist !== next.proxyAllowlist ||
        prev.proxyForceHttp1 !== next.proxyForceHttp1
      ) {
        try {
          if (readProxyRouterState(paths.data)) {
            void reloadProxyRouter(paths.data).catch(() => {});
          }
        } catch {}
      }
      if (prev.betaThinkingTranslate && !next.betaThinkingTranslate) stop.purgeTranslateCache?.();
      stop.syncTitleRenamer?.();
      if (next.currency && next.currency !== 'USD') void fxStore.refresh({ currency: next.currency }).catch(() => {});
      return next;
    },
    onCheckUpdate: () => {
      const current = settings.get();
      return checkForUpdates({ currentVersion: version, channel: current.updateChannel, language: current.language, home: paths.home });
    },
    onInstallUpdate: ({ version: expectedVersion } = {}) => startUpdate({ currentVersion: version, expectedVersion, channel: settings.get().updateChannel, home: paths.home }),
    onUpdateStatus: () => updateStatus(paths.home, version)
  }).catch(() => async () => {});
  const close = await serveRuntime({ directory: join(paths.data, 'runtime'), version, stop, health: stop.health });
  for (const event of ['SIGINT', 'SIGTERM']) process.on(event, async () => { await stop(); await closeWebUi(); await close(); process.exit(0); });
}
