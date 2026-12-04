import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicWriteJson } from './atomic-fs.mjs';
import { DEBUG_FLAG, resolveAntigravityExecutable } from './launcher.mjs';
import { getLocalePack } from './locales/index.mjs';
import { executorTerminationState } from './progress.mjs';
import { WINDOWS_TRAY_SETTING_KEYS } from './settings.mjs';
import { toZhTw } from './zh-tw.mjs';

const script = fileURLToPath(new URL('./windows-tray.ps1', import.meta.url));
const powerShellArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script];
const execute = promisify(execFile);
export const WINDOWS_TRAY_LOGIN_RECEIPT = 'windows-tray-login.json';
const trayKeys = WINDOWS_TRAY_SETTING_KEYS.filter(key => key !== 'windowsTrayAutoStart');
const statuses = new Set(['running', 'waiting', 'stopping', 'completed', 'error', 'cancelled']);
const isActive = status => status === 'running' || status === 'stopping' || status === 'waiting';
const observationLimit = 256;
const disconnectGraceMs = 20_000;
const isProcessAlive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code !== 'ESRCH'; }
};

function powerShell(env) {
  return win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export async function setWindowsTrayLogin(enabled, {
  platform = process.platform, env = process.env, home, executeFile = execute,
  target = enabled ? resolveAntigravityExecutable({ platform, env, home }) : ''
} = {}) {
  if (platform !== 'win32') return;
  if (enabled && (!win32.isAbsolute(target) || win32.basename(target).toLowerCase() !== 'antigravity.exe' || /["\x00-\x1f]/.test(target))) {
    throw new Error('Antigravity.exe was not found.');
  }
  const command = enabled ? '"' + target + '" ' + DEBUG_FLAG : '';
  await executeFile(powerShell(env), [...powerShellArgs, '-Login', enabled ? 'enable' : 'remove'], {
    env: { ...env, AGY_POWERTOOLS_TRAY_LOGIN_COMMAND: command }, windowsHide: true, timeout: 5000
  });
}

export async function quitWindowsTrayDesktop({ portFile, pid, connect, fetchMetadata = fetch, isAlive = isProcessAlive }) {
  const port = Number(readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error('Antigravity debug endpoint is unavailable.');
  }
  const host = '127.0.0.1:' + port;
  const result = await fetchMetadata('http://' + host + '/json/version', {
    signal: AbortSignal.timeout(2000), redirect: 'error'
  });
  if (!result.ok) throw new Error('Antigravity debug endpoint is unavailable.');
  const metadata = await result.json();
  const endpoint = new URL(metadata.webSocketDebuggerUrl);
  if (endpoint.protocol !== 'ws:' || endpoint.host !== host || endpoint.username || endpoint.password ||
    !/^\/devtools\/browser\/[0-9a-f-]{36}$/i.test(endpoint.pathname) || endpoint.search || endpoint.hash) {
    throw new Error('Unexpected Antigravity browser endpoint.');
  }
  const browser = await connect(endpoint.href);
  try {
    const { processInfo } = await browser.send('SystemInfo.getProcessInfo');
    if (!processInfo?.some(process => process.type === 'browser' && process.id === pid)) {
      throw new Error('Antigravity debug endpoint belongs to a different process.');
    }
    // Electron dispatches Browser.close to its normal app quit path.
    try { await browser.send('Browser.close'); }
    catch (error) {
      // The server can close its socket before sending the command response.
      if (browser.socket.readyState === WebSocket.OPEN) throw error;
    }
  } finally {
    browser.socket.close();
  }
  const deadline = Date.now() + 6000;
  while (isAlive(pid) && Date.now() < deadline) await delay(100);
  if (isAlive(pid)) throw new Error('Antigravity did not quit.');
}

export function createTraySessionMonitor(now = Date.now) {
  const known = new Map();
  return {
    clear: () => known.clear(),
    watched: (scope) => {
      const cutoff = now() - disconnectGraceMs;
      return [...known.values()].filter(item => isActive(item.status) && item.scope === scope && item.seenAt >= cutoff).map(item => item.id);
    },
    update(snapshots) {
      const sampledAt = now();
      for (const [key, item] of known) {
        if (isActive(item.status) && sampledAt - item.seenAt > disconnectGraceMs) known.delete(key);
      }
      const observations = new Map();
      for (const { scope, items } of snapshots) {
        for (const item of (Array.isArray(items) ? items.slice(0, observationLimit) : [])) {
          if (typeof item?.id !== 'string' || !/^[\w-]{1,128}$/.test(item.id)) continue;
          const termination = item.status === 'terminal' ? executorTerminationState(item.reason) : null;
          const status = termination === 'complete' ? 'completed'
            : termination === 'stopped' ? 'cancelled'
            : termination === 'error' ? 'error' : item.status;
          if (!statuses.has(status)) continue;
          const key = JSON.stringify([scope, item.id]);
          const revision = Number.isFinite(item.revision) ? item.revision : 0;
          const prev = observations.get(key);
          if (!prev || revision > prev.revision || (revision === prev.revision && isActive(status))) {
            observations.set(key, { scope, id: item.id, status, revision });
          }
        }
      }
      const counts = { running: 0, waiting: 0, completed: 0, error: 0 };
      let justCompleted = 0;
      for (const [key, item] of observations) {
        const prev = known.get(key);
        if (prev && item.revision < prev.revision) continue;
        if (!prev && !isActive(item.status)) continue;
        if (prev && isActive(prev.status) && item.status === 'completed') justCompleted++;
        known.delete(key);
        known.set(key, { ...item, seenAt: sampledAt });
        if (item.status === 'waiting') counts.waiting++;
        else if (isActive(item.status)) counts.running++;
      }
      while (known.size > observationLimit) known.delete(known.keys().next().value);
      for (const item of known.values()) {
        if (item.status === 'completed' || item.status === 'error') counts[item.status]++;
      }
      return { counts, justCompleted };
    }
  };
}

function trayText(language, zh, en) {
  if (language === 'zh-CN') return zh;
  if (language === 'zh-TW') return toZhTw(zh);
  return getLocalePack(language)?.uiEntries?.[en] || en;
}

export function createWindowsTray({
  dataDir, home, env = process.env, spawnProcess = spawn, setLogin = setWindowsTrayLogin,
  onStatus = console.error
}) {
  const sessions = createTraySessionMonitor();
  const startedFile = join(dataDir, 'windows-tray-started.json');
  const loginFile = join(dataDir, WINDOWS_TRAY_LOGIN_RECEIPT);
  const pending = new Map();
  let child, stopping, quitDesktop, current = {}, identity, lastConfig = '', retryAt = 0, startTimer;
  let nextId = 0, stopped = false, firstSync = true, armStartup = false;
  let appliedLogin = false, loginMayExist = false, loginWork, lastLoginWanted, loginRetryAt = 0;
  let counts = null;
  const phrase = (zh, en) => trayText(current.language, zh, en);
  const wanted = () => current.enabled === true && trayKeys.some(key => current[key] === true);
  const write = msg => {
    if (!child?.stdin?.writable || child.stdin.destroyed || child.stdin.writableLength > 8192) return false;
    child.stdin.write(JSON.stringify(msg) + '\n');
    return true;
  };

  function config() {
    if (!identity || !wanted()) return;
    const msg = {
      type: 'config',
      minimize: current.windowsTrayMinimize === true,
      close: current.windowsTrayClose === true,
      allowStartHidden: current.windowsTrayStartHidden === true,
      startHidden: armStartup,
      openLabel: phrase('打开 Antigravity', 'Open Antigravity'),
      quitLabel: phrase('退出 Antigravity', 'Quit Antigravity'),
      tooltip: counts ? phrase(
        'Powertools：运行 ' + counts.running + '，等待 ' + counts.waiting + '，完成 ' + counts.completed + '，异常 ' + counts.error,
        'Powertools: ' + counts.running + ' running, ' + counts.waiting + ' waiting, ' + counts.completed + ' done, ' + counts.error + ' errors'
      ) : 'Agy Powertools',
      statusLabel: counts ? phrase(
        '运行 ' + counts.running + ' / 等待 ' + counts.waiting + ' / 完成 ' + counts.completed + ' / 异常 ' + counts.error,
        counts.running + ' running / ' + counts.waiting + ' waiting / ' + counts.completed + ' completed / ' + counts.error + ' errors'
      ) : ''
    };
    armStartup = false;
    const key = JSON.stringify({ ...msg, startHidden: false });
    if ((key !== lastConfig || msg.startHidden) && write(msg)) lastConfig = key;
  }

  function onMessage(line, process) {
    if (process !== child || stopping || stopped || !wanted()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.type === 'ready' && Number.isSafeInteger(message.pid) && Number.isSafeInteger(message.startedAt)) {
      clearTimeout(startTimer);
      identity = { pid: message.pid, startedAt: message.startedAt };
      // A replacement helper first restores any windows left by its predecessor.
      write({ type: 'recover' });
      if (armStartup) {
        try {
          const previous = JSON.parse(readFileSync(startedFile, 'utf8'));
          if (previous.pid === identity.pid && previous.startedAt === identity.startedAt) armStartup = false;
        } catch {}
        // A sidecar hot reload on a long-running desktop isn't a desktop launch.
        if (Date.now() - identity.startedAt > 120_000) armStartup = false;
      }
      config();
    } else if (message?.type === 'startup-hidden' && identity) {
      try { atomicWriteJson(startedFile, identity); } catch {}
    } else if (message?.type === 'hidden') {
      pending.get(message.id)?.(message.ok === true);
    } else if (message?.type === 'quit' && identity) {
      Promise.resolve().then(() => quitDesktop(identity.pid)).catch(() => {
        if (process === child) write({
          type: 'quit-failed', title: 'Agy Powertools',
          body: phrase('无法请求正常退出，请使用 Antigravity 官方托盘的退出菜单。', 'Could not quit. Use Quit from the Antigravity tray icon.')
        });
      });
    }
  }

  function start() {
    retryAt = Date.now() + 15_000;
    let process;
    try {
      process = spawnProcess(powerShell(env), [...powerShellArgs, '-OwnerPid', String(globalThis.process.pid)], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env
      });
    } catch {
      onStatus('Windows tray helper could not start.');
      return;
    }
    child = process;
    const reader = createInterface({ input: process.stdout });
    reader.on('line', line => onMessage(line, process));
    process.stdin.on('error', () => {});
    process.once('error', () => onStatus('Windows tray helper could not start.'));
    process.once('close', code => {
      reader.close();
      clearTimeout(startTimer);
      if (process !== child) return;
      if (code && !stopping && wanted()) onStatus('Windows tray helper exited (' + code + ').');
      child = null;
      identity = null;
      lastConfig = '';
      for (const resolve of pending.values()) resolve(false);
    });
    startTimer = setTimeout(() => {
      if (process === child && !identity) void stopHelper();
    }, 10_000);
    startTimer.unref();
  }

  function stopHelper() {
    if (stopping || !child) return stopping;
    const process = child;
    stopping = new Promise(resolve => {
      // Close the pipe even if the command buffer is full. EOF also restores.
      write({ type: 'stop' });
      process.stdin.end();
      const timeout = setTimeout(resolve, 1800);
      process.once('close', () => { clearTimeout(timeout); resolve(); });
    }).finally(() => { stopping = null; });
    return stopping;
  }

  function syncLogin() {
    const enabled = current.enabled === true && current.windowsTrayAutoStart === true;
    if (enabled !== lastLoginWanted) loginRetryAt = 0;
    lastLoginWanted = enabled;
    if (loginWork || (enabled ? appliedLogin : !loginMayExist) || Date.now() < loginRetryAt) return;
    loginRetryAt = Date.now() + 15_000;
    loginWork = Promise.resolve().then(async () => {
      if (enabled) {
        atomicWriteJson(loginFile, { owned: true });
        loginMayExist = true;
      }
      await setLogin(enabled, { home, env });
      appliedLogin = enabled;
      if (!enabled) {
        rmSync(loginFile, { force: true });
        loginMayExist = false;
      }
      return true;
    }).catch(() => {
      onStatus('Could not update the Powertools Windows sign-in entry.');
      return false;
    }).then(success => {
      loginWork = null;
      if (success && !stopped) syncLogin();
    });
  }

  return {
    setQuitHandler: fn => { quitDesktop = fn; },
    sync(settings) {
      if (stopped) return;
      current = settings;
      if (firstSync) {
        armStartup = current.enabled === true && current.windowsTrayStartHidden === true;
        // Recover a registration left behind if the sidecar was stopped during disable.
        loginMayExist = existsSync(loginFile);
        firstSync = false;
      }
      if (!current.enabled || !current.windowsTrayStartHidden) armStartup = false;
      syncLogin();
      if (!wanted()) {
        counts = null;
        sessions.clear();
        void stopHelper();
        return;
      }
      if (!child && !stopping && Date.now() >= retryAt) start();
      config();
    },
    collecting: () => Boolean(identity && wanted()),
    watched: sessions.watched,
    observe(snapshots) {
      if (!identity || !wanted()) return;
      const result = sessions.update(snapshots);
      counts = snapshots.length ? result.counts : null;
      config();
      if (current.windowsTrayNotifications && result.justCompleted) {
        write({
          type: 'notify',
          title: phrase('Antigravity 后台任务已完成', 'Antigravity background tasks completed'),
          body: phrase(result.justCompleted + ' 个会话已完成。', result.justCompleted + ' completed.')
        });
      }
    },
    hideForeground() {
      if (!identity || !wanted() || !current.windowsTrayClose) return Promise.resolve(false);
      return new Promise(resolve => {
        const id = ++nextId;
        const timeout = setTimeout(() => pending.get(id)?.(false), 700);
        pending.set(id, result => { clearTimeout(timeout); pending.delete(id); resolve(result); });
        if (!write({ type: 'hide', id })) pending.get(id)(false);
      });
    },
    async stop() {
      stopped = true;
      await Promise.allSettled([stopHelper(), loginWork]);
      if (!current.enabled || !current.windowsTrayAutoStart) {
        syncLogin();
        await loginWork;
      }
    }
  };
}
