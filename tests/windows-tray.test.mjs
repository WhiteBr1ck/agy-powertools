import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { collectPackage } from '../lib/package.mjs';
import { DEFAULT_SETTINGS, exportSettingsPayload, sanitizeImportedSettings, WINDOWS_TRAY_SETTING_KEYS } from '../lib/settings.mjs';
import { createTraySessionMonitor, createWindowsTray, quitWindowsTrayDesktop, setWindowsTrayLogin } from '../lib/windows-tray.mjs';

test('Windows tray settings default off and require an explicit device-local choice', () => {
  for (const key of WINDOWS_TRAY_SETTING_KEYS) assert.equal(DEFAULT_SETTINGS[key], false);
  const patch = Object.fromEntries(WINDOWS_TRAY_SETTING_KEYS.map(key => [key, true]));
  const exported = exportSettingsPayload({ ...DEFAULT_SETTINGS, ...patch });
  assert.ok(WINDOWS_TRAY_SETTING_KEYS.every(key => !(key in exported.settings)));
  const imported = sanitizeImportedSettings({ ...exported, settings: { ...exported.settings, ...patch } });
  assert.deepEqual(imported.skippedKeys, WINDOWS_TRAY_SETTING_KEYS);
});

test('default Windows tray options create no helper or sign-in entry', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-tray-off-'));
  try {
    let calls = 0;
    const tray = createWindowsTray({
      dataDir, spawnProcess: () => { calls++; }, setLogin: async () => { calls++; }
    });
    tray.sync(DEFAULT_SETTINGS);
    assert.equal(tray.collecting(), false);
    await tray.stop();
    assert.equal(calls, 0);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('tray status deduplicates windows and notifies only confirmed active-to-complete transitions', () => {
  let now = 0;
  const monitor = createTraySessionMonitor(() => now);
  const task = (id, status, revision = 1, reason) => ({ id, status, revision, reason });
  const local = (...items) => ({ scope: 'local', items });
  const a = task('a', 'running');
  const initial = monitor.update([
    local(a, task('already-done', 'terminal', 1, 4), task('approval', 'waiting'), task('cancel', 'stopping')),
    local(a),
    { scope: 'ssh:example', items: [a] }
  ]);
  assert.deepEqual(initial, { counts: { running: 3, waiting: 1, completed: 0, error: 0 }, justCompleted: 0 });
  assert.deepEqual(monitor.watched('local'), ['a', 'approval', 'cancel']);
  const next = [
    local(task('a', 'terminal', 2, 4), task('approval', 'terminal', 2, 6), task('cancel', 'terminal', 2, 2)),
    local(a)
  ];
  assert.deepEqual(monitor.update(next), { counts: { running: 0, waiting: 0, completed: 1, error: 1 }, justCompleted: 1 });
  assert.equal(monitor.update(next).justCompleted, 0);
  assert.equal(monitor.update([]).counts.completed, 1);
  assert.deepEqual(monitor.watched('ssh:example'), ['a']);
  now = 21_000;
  assert.deepEqual(monitor.watched('ssh:example'), []);
  assert.equal(monitor.update([{ scope: 'ssh:example', items: [task('a', 'terminal', 2, 4)] }]).justCompleted, 0);
});

test('sign-in registration hands the literal command to the current-user Windows helper', async () => {
  const calls = [];
  const executeFile = async (...args) => calls.push(args);
  const target = 'C:\\Users\\Test Name\\Apps\\Antigravity.exe';
  await setWindowsTrayLogin(true, { platform: 'win32', target, executeFile });
  await setWindowsTrayLogin(false, { platform: 'win32', executeFile });
  await setWindowsTrayLogin(true, { platform: 'linux', target, executeFile });
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1].at(-1), 'enable');
  assert.equal(calls[0][2].env.AGY_POWERTOOLS_TRAY_LOGIN_COMMAND, '"' + target + '" --remote-debugging-port=0');
  assert.equal(calls[1][1].at(-1), 'remove');
  await assert.rejects(setWindowsTrayLogin(true, { platform: 'win32', target: 'Antigravity.exe', executeFile }));
  assert.equal(calls.length, 2);
});

test('tray Quit verifies the browser PID and accepts a socket closed by Electron shutdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-tray-quit-'));
  try {
    const portFile = join(dir, 'DevToolsActivePort');
    writeFileSync(portFile, '43210\r\n');
    const host = 'ws://127.0.0.1:43210';
    const path = '/devtools/browser/12345678-1234-4321-9876-123456789abc';
    const options = {
      portFile,
      pid: 1234,
      fetchMetadata: async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: host + path }) })
    };
    const calls = [];
    const socket = { readyState: WebSocket.OPEN, close: () => calls.push('socket closed') };
    const connect = async () => ({
      socket,
      async send(method) {
        calls.push(method);
        if (method === 'SystemInfo.getProcessInfo') return { processInfo: [{ type: 'browser', id: 1234 }] };
        socket.readyState = WebSocket.CLOSED;
        throw new Error('connection closed');
      }
    });
    await assert.rejects(quitWindowsTrayDesktop({ ...options, pid: 8765, connect }), /different process/);
    assert.deepEqual(calls, ['SystemInfo.getProcessInfo', 'socket closed']);
    calls.length = 0;
    await quitWindowsTrayDesktop({ ...options, connect, isAlive: () => false });
    assert.deepEqual(calls, ['SystemInfo.getProcessInfo', 'Browser.close', 'socket closed']);
    await assert.rejects(quitWindowsTrayDesktop({
      ...options, connect, fetchMetadata: async () => ({
        ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://192.0.2.1:43210' + path })
      })
    }), /Unexpected/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Windows tray ships its interop source and compiles with Windows PowerShell', {
  skip: process.platform !== 'win32'
}, async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = collectPackage(root).files.map(file => file.path);
  for (const ext of ['mjs', 'ps1', 'cs']) assert.ok(files.includes('lib/windows-tray.' + ext));
  assert.ok(files.includes('assets/windows-tray.ico'));
  await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'lib', 'windows-tray.ps1'), '-Check'
  ], { windowsHide: true, timeout: 15000 });
});
