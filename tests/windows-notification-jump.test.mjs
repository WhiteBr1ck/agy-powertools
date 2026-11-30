import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  buildWindowsClickableToastSpec,
  showWindowsClickableToast,
  startNativeIntegration
} from '../lib/native-host.mjs';

const nativeUiSource = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');

function createFakeChild() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

function createNotificationTestPage({
  platform = 'win32',
  sshKind = 'local',
  enabled = true,
  projectByConv = {},
  hostReply = { ok: true }
} = {}) {
  const node = () => ({
    dataset: {}, isConnected: false,
    append(child) { child.isConnected = true; },
    setAttribute() {}, addEventListener() {}, remove() { this.isConnected = false; }
  });
  const attrs = new Set();
  const document = {
    readyState: 'complete',
    head: node(),
    body: node(),
    documentElement: {
      toggleAttribute(name, force) { if (force === undefined ? !attrs.has(name) : force) attrs.add(name); else attrs.delete(name); },
      removeAttribute(name) { attrs.delete(name); },
      hasAttribute(name) { return attrs.has(name); }
    },
    createElement() { return node(); },
    addEventListener() {},
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };
  const origSendCalls = [];
  const origBridge = {
    async send(opts) { origSendCalls.push(opts); },
    openSystemPreferences() {},
    onClicked() { return () => {}; }
  };
  const notifService = { bridge: origBridge };
  const navCalls = [];
  const deepLinkListeners = new Set();
  const nativeClickListeners = new Set();
  const hostCalls = [];
  const byId = Object.fromEntries(Object.entries(projectByConv).map(([cid, projectId]) => [cid, { projectId }]));
  const context = vm.createContext({
    document,
    location: { pathname: '/', assign() {} },
    URL,
    AbortController,
    React: { createElement() { return {}; } },
    ReactDOM: { createRoot() { throw new Error('No DOM roots expected'); } },
    HC() {},
    __agyPlatform: platform,
    __agyInitialSettings: { enabled },
    sshRemote: sshKind ? { kind: sshKind } : undefined,
    deepLink: {
      onDeepLink(cb) {
        deepLinkListeners.add(cb);
        return () => { deepLinkListeners.delete(cb); };
      }
    },
    nativeNotifications: {
      send: origBridge.send,
      openSystemPreferences: origBridge.openSystemPreferences,
      onClicked(cb) {
        nativeClickListeners.add(cb);
        return () => { nativeClickListeners.delete(cb); };
      }
    },
    __agyNativeAdapter: {
      wrap() {},
      notificationService: () => notifService,
      conversationDirectory: () => ({ byId }),
      router: () => ({
        async navigate(target) { navCalls.push(JSON.parse(JSON.stringify(target))); }
      })
    },
    __agyPowertoolsHost(raw) {
      const req = JSON.parse(raw);
      hostCalls.push(req);
      const reply = typeof hostReply === 'function' ? hostReply(req) : (req.method === 'notification.winToast' ? hostReply : {});
      queueMicrotask(() => context.__agyPowertoolsReceive?.(req.id, reply));
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {}
  });
  context.window = context;
  vm.runInContext(nativeUiSource, context);
  return {
    context,
    notifService,
    origBridge,
    origSendCalls,
    navCalls,
    hostCalls,
    deepLinkListeners,
    nativeClickListeners
  };
}

test('buildWindowsClickableToastSpec validates IDs, builds protocol URL, sanitizes text, and inherits env', () => {
  assert.deepEqual(buildWindowsClickableToastSpec({ cascadeId: '' }), { ok: false, error: 'invalid-cascade-id' });
  assert.deepEqual(buildWindowsClickableToastSpec({ cascadeId: '../bad' }), { ok: false, error: 'invalid-cascade-id' });

  const spec = buildWindowsClickableToastSpec({
    title: '  Agent\0 Title  ',
    body: 'Line 1\0 & <tag>',
    silent: true,
    notificationId: 'agent-finished-abc',
    cascadeId: 'ef53331a-eb97-48d3-903f-3712ff67fb59',
    projectId: '8ff93bf7-a908-4a32-aa3e-6d60c1bb188c',
    env: { SystemRoot: 'D:\\WinRoot', CUSTOM_TEST_VAR: 'kept' }
  });
  assert.equal(spec.ok, true);
  assert.equal(spec.psExe, 'D:\\WinRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(
    spec.launchUrl,
    'antigravity://agy-powertools-jump?cascadeId=ef53331a-eb97-48d3-903f-3712ff67fb59&project=8ff93bf7-a908-4a32-aa3e-6d60c1bb188c'
  );
  assert.equal(spec.env.AGY_TOAST_AUMID, 'electron.app.Antigravity');
  assert.equal(spec.env.AGY_TOAST_TITLE, 'Agent Title');
  assert.equal(spec.env.AGY_TOAST_BODY, 'Line 1 & <tag>');
  assert.equal(spec.env.AGY_TOAST_SILENT, '1');
  assert.equal(spec.env.AGY_TOAST_LAUNCH, spec.launchUrl);
  assert.equal(spec.env.AGY_TOAST_GROUP, 'agy-jump');
  assert.match(spec.env.AGY_TOAST_TAG, /^agy-[0-9a-f]{16}$/);
  assert.equal(spec.env.CUSTOM_TEST_VAR, 'kept');

  const noProj = buildWindowsClickableToastSpec({
    title: '',
    body: '',
    silent: false,
    cascadeId: 'conv_123',
    projectId: '../evil'
  });
  assert.equal(noProj.ok, true);
  assert.equal(noProj.launchUrl, 'antigravity://agy-powertools-jump?cascadeId=conv_123');
  assert.equal(noProj.env.AGY_TOAST_TITLE, 'Antigravity');
  assert.equal(noProj.env.AGY_TOAST_SILENT, '0');
});

test('showWindowsClickableToast handles platform guard, exit codes, spawn errors, and timeouts cleanly', async () => {
  let spawned = 0;
  const nonWin = await showWindowsClickableToast({
    cascadeId: 'conv-1',
    platform: 'darwin',
    spawnFn: () => { spawned++; return createFakeChild(); }
  });
  assert.deepEqual(nonWin, { ok: false, error: 'unsupported-platform' });
  assert.equal(spawned, 0);

  let lastSpawnArgs = null;
  const okRes = await showWindowsClickableToast({
    title: 'Antigravity',
    body: 'Done',
    cascadeId: 'conv-1',
    platform: 'win32',
    spawnFn: (exe, args, opts) => {
      lastSpawnArgs = { exe, args, opts };
      const child = createFakeChild();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    }
  });
  assert.deepEqual(okRes, { ok: true });
  assert.equal(lastSpawnArgs.opts.windowsHide, true);

  const failRes = await showWindowsClickableToast({
    cascadeId: 'conv-1',
    platform: 'win32',
    spawnFn: () => {
      const child = createFakeChild();
      queueMicrotask(() => {
        child.stderr.emit('data', 'WinRT failure');
        child.emit('close', 1);
      });
      return child;
    }
  });
  assert.deepEqual(failRes, { ok: false, error: 'WinRT failure' });

  const errRes = await showWindowsClickableToast({
    cascadeId: 'conv-1',
    platform: 'win32',
    spawnFn: () => {
      const child = createFakeChild();
      queueMicrotask(() => child.emit('error', new Error('ENOENT')));
      return child;
    }
  });
  assert.deepEqual(errRes, { ok: false, error: 'ENOENT' });

  let timedOutChild = null;
  const timeoutRes = await showWindowsClickableToast({
    cascadeId: 'conv-1',
    platform: 'win32',
    timeoutMs: 20,
    spawnFn: () => {
      timedOutChild = createFakeChild();
      return timedOutChild;
    }
  });
  assert.deepEqual(timeoutRes, { ok: false, error: 'timeout' });
  assert.equal(timedOutChild.killed, true);
});

test('native-host dispatches notification.winToast RPC to showWinToast', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wintoast-host-'));
  const origin = 'https://127.0.0.1:61234';
  const listeners = new Set();
  const replies = [];
  const mockClient = {
    onEvent(fn) { listeners.add(fn); },
    emit(ev) { return Promise.all([...listeners].map(fn => fn(ev))); },
    socket: { addEventListener() {}, close() {} },
    async send(method, params = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr.includes('navigator.userAgent')) {
          return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.36.0', isHub: true, sshKind: 'local', sshHost: '', title: 'Antigravity' } } };
        }
        const m = expr.match(/globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)$/);
        if (m) replies.push({ id: Number(m[1]), payload: JSON.parse(m[2]) });
        return { result: { value: true } };
      }
      return {};
    }
  };
  const toastCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).endsWith('/json/list')) {
      return { ok: true, async json() { return [{ id: 'tab-1', type: 'page', title: 'Antigravity', url: `${origin}/c/test`, webSocketDebuggerUrl: 'ws://127.0.0.1:9999/page/1' }]; } };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  let stop;
  try {
    const portFile = join(dir, 'DevToolsActivePort');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(portFile, '9999\n/devtools/browser/test\n');
    stop = startNativeIntegration({
      parseSessionData: () => ({}),
      portFile,
      dataDir: dir,
      onStatus() {},
      connect: async () => mockClient,
      discover: async () => ({ resolve: 'r', segment: 's', menu: 'm' }),
      platform: 'win32',
      showWinToast: async opts => {
        toastCalls.push(opts);
        return { ok: true };
      }
    });
    await new Promise(r => setTimeout(r, 80));
    await mockClient.emit({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 7, origin, auxData: { isDefault: true, frameId: 'main-frame' } } }
    });
    await mockClient.emit({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyPowertoolsHost',
        executionContextId: 7,
        payload: JSON.stringify({
          id: 42,
          method: 'notification.winToast',
          title: 'Antigravity',
          body: 'Agent finished',
          silent: true,
          notificationId: 'agent-finished-1',
          cascadeId: 'conv-abc',
          projectId: 'proj-xyz'
        })
      }
    });
    assert.equal(toastCalls.length, 1);
    assert.equal(toastCalls[0].cascadeId, 'conv-abc');
    assert.equal(toastCalls[0].projectId, 'proj-xyz');
    assert.equal(toastCalls[0].notificationId, 'agent-finished-1');
    assert.equal(toastCalls[0].silent, true);
    assert.equal(toastCalls[0].platform, 'win32');
    assert.deepEqual(replies.find(r => r.id === 42)?.payload, { ok: true });
  } finally {
    globalThis.fetch = origFetch;
    await stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native-ui intercepts Windows local notifications, falls back safely, handles deepLink jumps, and restores on dispose', async () => {
  const p = createNotificationTestPage({
    platform: 'win32',
    sshKind: 'local',
    projectByConv: { 'conv-123': 'proj-456' },
    hostReply: { ok: true }
  });
  assert.equal(Boolean(p.notifService.bridge.__agyWinToastBridge), true);
  assert.equal(p.deepLinkListeners.size, 1);
  assert.equal(p.nativeClickListeners.size, 1);

  await p.notifService.bridge.send({
    id: 'agent-finished-1',
    title: 'Antigravity',
    body: 'Agent finished: test',
    silent: true,
    payload: { cascadeId: 'conv-123', type: 'request_action' }
  });
  assert.equal(p.origSendCalls.length, 0);
  const rpcReq = p.hostCalls.find(c => c.method === 'notification.winToast');
  assert.ok(rpcReq);
  assert.equal(rpcReq.cascadeId, 'conv-123');
  assert.equal(rpcReq.projectId, 'proj-456');
  assert.equal(rpcReq.notificationId, 'agent-finished-1');

  // Notifications without a cascadeId pass straight through to native bridge
  await p.notifService.bridge.send({ id: 'generic', title: 'Info', body: 'Hello' });
  assert.equal(p.origSendCalls.length, 1);

  // Protocol activation deep link navigates with project search param
  const [onDeepLink] = [...p.deepLinkListeners];
  onDeepLink('antigravity://oauth-success?code=123');
  onDeepLink('antigravity://agy-powertools-jump?cascadeId=../bad');
  assert.equal(p.navCalls.length, 0);

  onDeepLink('antigravity://agy-powertools-jump?cascadeId=conv-123');
  assert.equal(p.navCalls.length, 1);
  assert.deepEqual(p.navCalls[0], {
    to: '/c/$cascadeId',
    params: { cascadeId: 'conv-123' },
    search: { project: 'proj-456' }
  });

  // Explicit project param overrides directory lookup
  onDeepLink('antigravity://agy-powertools-jump?cascadeId=conv-999&project=proj-explicit');
  assert.equal(p.navCalls.length, 2);
  assert.deepEqual(p.navCalls[1], {
    to: '/c/$cascadeId',
    params: { cascadeId: 'conv-999' },
    search: { project: 'proj-explicit' }
  });

  // Native onClicked fallback also resolves projectId
  const [onNativeClick] = [...p.nativeClickListeners];
  onNativeClick({ cascadeId: 'conv-777' });
  assert.equal(p.navCalls.length, 3);
  assert.deepEqual(p.navCalls[2], {
    to: '/c/$cascadeId',
    params: { cascadeId: 'conv-777' }
  });

  // Dispose restores original bridge and unsubscribes listeners
  p.context.__agyPowertools.dispose();
  assert.equal(p.notifService.bridge, p.origBridge);
  assert.equal(p.deepLinkListeners.size, 0);
  assert.equal(p.nativeClickListeners.size, 0);
});

test('native-ui falls back to native send when winToast fails and skips patching on macOS or SSH windows', async () => {
  const failPage = createNotificationTestPage({
    platform: 'win32',
    sshKind: 'local',
    hostReply: { ok: false, error: 'winrt-error' }
  });
  await failPage.notifService.bridge.send({
    id: 'n1',
    title: 'Antigravity',
    body: 'Fallback check',
    payload: { cascadeId: 'conv-1' }
  });
  assert.equal(failPage.origSendCalls.length, 1);
  failPage.context.__agyPowertools.dispose();

  const macPage = createNotificationTestPage({ platform: 'darwin', sshKind: 'local' });
  assert.equal(macPage.notifService.bridge, macPage.origBridge);
  macPage.context.__agyPowertools.dispose();

  const sshPage = createNotificationTestPage({ platform: 'win32', sshKind: 'ssh' });
  assert.equal(sshPage.notifService.bridge, sshPage.origBridge);
  sshPage.context.__agyPowertools.dispose();
});
