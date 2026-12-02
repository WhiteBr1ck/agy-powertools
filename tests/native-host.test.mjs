import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { pricedSession, startNativeIntegration } from '../lib/native-host.mjs';

const origin = 'https://127.0.0.1:54999';
const fileMethods = ['open', 'openWithList', 'openWith', 'reveal', 'copy', 'path', 'attach'];
const pasteBinding = '__agyPowertoolsPasteHost';
const pasteMethod = 'file.savePastedText';

async function startHost(t, { evaluateProbe, platform = process.platform, env = {}, settings = {}, options = {} }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-host-security-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  const localFile = join(dataDir, 'Downloads sample.png');
  writeFileSync(portFile, '54999');
  writeFileSync(localFile, 'sample');
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54999/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));
  const calls = [];
  const replies = new Map();
  let receive;
  let closed = false;
  let requestId = 0;
  let contextId = 1;
  const createContext = () => receive({ method: 'Runtime.executionContextCreated', params: { context: {
    id: contextId, origin, auxData: { isDefault: true, frameId: 'frame' }
  } } });
  const sendBinding = async (name, method, payload) => {
    const id = ++requestId;
    await receive({ method: 'Runtime.bindingCalled', params: {
      name, executionContextId: contextId, payload: JSON.stringify({ ...payload, id, method })
    } });
    return replies.get(id);
  };
  const rpc = (method, uri = pathToFileURL(localFile).href, params = {}) => sendBinding('__agyPowertoolsHost', method, { uri, ...params });
  const host = startNativeIntegration({
    dataDir, portFile, platform, env, wsl: false,
    settings: { get: () => ({ enabled: true, fileContextMenu: true, ...settings }) },
    parseSessionData: () => ({}),
    ...options,
    onStatus() {},
    discover: async () => [],
    connect: async () => ({
      socket: { addEventListener() {}, close() { closed = true; } },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        calls.push({ method, params });
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') await createContext();
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return evaluateProbe(params, rpc);
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => {
    await host();
    rmSync(dataDir, { recursive: true, force: true });
  });
  await host.ready;
  return {
    host, calls, dataDir, localFile, rpc, sendBinding, isClosed: () => closed,
    async navigate() {
      await receive({ method: 'Runtime.executionContextsCleared' });
      contextId += 1;
      await createContext();
    }
  };
}

test('local state revises cached pricing at UTC midnight and sends settings changes without reparsing', async t => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-host-state-'));
  const previous = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = previous;
    rmSync(appDataDir, { recursive: true, force: true });
  });
  const conversationId = 'conv-state';
  const logs = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, 'transcript.jsonl'), '{}\n');

  const promoTime = Date.parse('2026-11-30T23:59:59Z');
  t.mock.timers.enable({ apis: ['Date'], now: promoTime });
  let settings = { enabled: true, pricingMode: 'promo', language: 'en' };
  const request = { model: 'Gemini 4 Argon (High)', inputTokens: 1_000_000 };
  let parses = 0;
  const { rpc, dataDir } = await startHost(t, {
    evaluateProbe: () => ({ result: { value: { isHub: true } } }),
    options: {
      settings: { get: () => ({ ...settings }) },
      parseSessionData(id) {
        parses++;
        return { conversationId: id, requests: [request, { ...request, timestampMs: promoTime }] };
      }
    }
  });
  const state = knownRev => rpc('state', undefined, { conversationId, knownRev });
  const first = await state();
  assert.equal(first.costUsd, 4);
  assert.equal(parses, 1);
  assert.equal((await state(first.stateRev)).unchanged, true);

  settings = { ...settings, language: 'zh-CN' };
  const updated = await state(first.stateRev);
  assert.equal(updated.settings.language, 'zh-CN');
  assert.equal(updated.costUsd, 4);
  assert.notEqual(updated.stateRev, first.stateRev);
  assert.equal(parses, 1);
  assert.equal((await state(updated.stateRev)).unchanged, true);

  t.mock.timers.tick(1000);
  const nextDay = await state(updated.stateRev);
  assert.equal(nextDay.costUsd, 6);
  assert.notEqual(nextDay.stateRev, updated.stateRev);
  assert.equal(parses, 2);

  writeFileSync(join(dataDir, 'pricing.json'), JSON.stringify({
    rates: [{ model: 'gemini-4-argon', input: 7, cache: 0, output: 0 }]
  }));
  const newPricing = await state(nextDay.stateRev);
  assert.equal(newPricing.costUsd, 14);
  assert.notEqual(newPricing.stateRev, nextDay.stateRev);
  assert.equal((await state(newPricing.stateRev)).unchanged, true);
});

test('CDP retries the hub probe before installing its binding and preserves local attachment after navigation', async t => {
  let probes = 0;
  let initialized = true;
  let earlyReply;
  let initialContext;
  const state = await startHost(t, {
    async evaluateProbe(params, rpc) {
      probes += 1;
      if (probes === 1) {
        initialContext = params.contextId;
        earlyReply = await rpc('file.attach');
        throw new Error('Execution context initializing');
      }
      const value = await runInNewContext(params.expression, {
        location: { origin },
        navigator: { userAgent: initialized && probes !== 2 ? 'Antigravity/2.36.0' : '' },
        document: { title: 'Antigravity' }
      });
      return { result: { value } };
    }
  });
  assert.equal(initialContext, 1);
  assert.equal(earlyReply, undefined);
  assert.equal(probes, 3);
  assert.deepEqual(state.calls.slice(0, 6).map(call => call.method), [
    'Page.getFrameTree', 'Runtime.enable', 'Runtime.evaluate', 'Runtime.evaluate', 'Runtime.evaluate', 'Runtime.addBinding'
  ]);
  assert.equal(state.calls[5].params.name, '__agyPowertoolsHost');
  assert.equal(state.calls[6].method, 'Runtime.addBinding');
  assert.equal(state.calls[6].params.name, pasteBinding);
  assert.equal(state.isClosed(), false);
  assert.equal((await state.rpc('file.attach')).base64, Buffer.from('sample').toString('base64'));

  initialized = false;
  await state.navigate();
  for (const method of fileMethods) {
    assert.match((await state.rpc(`file.${method}`)).error, /正在识别文件所在的窗口/);
  }
  initialized = true;
  assert.equal((await state.rpc('file.path')).path, state.localFile);
  assert.equal((await state.rpc('file.attach')).mode, 'media');
});

test('CDP closes rejected or unavailable hub probes without binding or injection', async t => {
  for (const verdict of [false, undefined, 'true', new Error('Probe failed')]) {
    await t.test(String(verdict), async sub => {
      const state = await startHost(sub, {
        evaluateProbe() {
          if (verdict instanceof Error) throw verdict;
          return { result: { value: { isHub: verdict } } };
        }
      });
      assert.equal(state.isClosed(), true);
      assert.equal((await state.host.health()).connected, false);
      assert.deepEqual(state.calls.map(call => call.method), [
        'Page.getFrameTree', 'Runtime.enable', 'Runtime.evaluate', 'Runtime.evaluate', 'Runtime.evaluate'
      ]);
      assert.equal(await state.rpc('file.attach'), undefined);
    });
  }
});

test('SSH renderer or SSH host configuration blocks every local file RPC', async t => {
  for (const windowSsh of [true, false]) {
    await t.test(windowSsh ? 'renderer SSH' : 'host SSH', async sub => {
      const { rpc, sendBinding } = await startHost(sub, {
        platform: 'linux',
        env: windowSsh ? {} : { SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22' },
        settings: { pasteCollapse: true },
        evaluateProbe: () => ({ result: { value: { isHub: true, sshKind: windowSsh ? 'ssh' : '' } } })
      });
      for (const method of ['open', 'openWith', 'reveal', 'copy']) {
        assert.match((await rpc(`file.${method}`)).error, /SSH/);
      }
      assert.deepEqual(await rpc('file.openWithList'), { ok: true, sshUnsupported: true, apps: [] });
      assert.equal((await rpc('file.path', 'file:///remote/sample.png')).path, '/remote/sample.png');
      const attachment = await rpc('file.attach', 'file:///remote/sample.png');
      assert.equal(attachment.mode, 'mention');
      assert.equal(attachment.path, '/remote/sample.png');
      assert.equal(attachment.base64, undefined);
      assert.match((await sendBinding(pasteBinding, pasteMethod, { base64: 'dGVzdA==' })).error, /SSH/);
    });
  }
});

test('The long-paste binding saves lossless files inside PowerTools data with the file menu disabled', async t => {
  const settings = { fileContextMenu: false, pasteCollapse: true };
  const { dataDir, localFile, sendBinding } = await startHost(t, {
    settings,
    evaluateProbe: () => ({ result: { value: { isHub: true } } })
  });
  const bytes = Buffer.from('INFO 日志\r\n'.repeat(200_000));
  const base64 = bytes.toString('base64');
  assert.equal(await sendBinding('__agyPowertoolsHost', pasteMethod, { base64: 'dGVzdA==' }), undefined);
  assert.equal(await sendBinding(pasteBinding, 'file.path', { uri: pathToFileURL(localFile).href }), undefined);
  for (const invalid of ['', 'invalid!', 'YQ', 'YQ=\n', 'YR==', 'YWJ=']) {
    assert.match((await sendBinding(pasteBinding, pasteMethod, { base64: invalid })).error, /无效/);
  }
  const dir = join(dataDir, 'pasted-text');
  const file = await sendBinding(pasteBinding, pasteMethod, { base64, path: localFile });
  assert.equal(file.path, join(dir, file.name));
  assert.equal(file.uri, pathToFileURL(file.path).href);
  assert.equal(file.mode, 'mention');
  assert.deepEqual(readdirSync(dir), [file.name]);
  assert.deepEqual(readFileSync(file.path), bytes);
  assert.equal(readFileSync(localFile, 'utf8'), 'sample');

  settings.pasteCollapse = false;
  assert.match((await sendBinding(pasteBinding, pasteMethod, { base64: 'dGVzdA==' })).error, /长文本粘贴已关闭/);
});

test('Saving pasted text prunes stale files and removes the oldest fresh files first when over budget', async t => {
  const { dataDir, sendBinding } = await startHost(t, {
    settings: { pasteCollapse: true },
    evaluateProbe: () => ({ result: { value: { isHub: true } } })
  });
  const dir = join(dataDir, 'pasted-text');
  mkdirSync(dir);
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const fixtures = [
    ['pasted-stale.txt', 15, 1],
    ['pasted-older.txt', 2, 129 * 1024 * 1024],
    ['pasted-recent.txt', 1, 128 * 1024 * 1024],
    ['unrelated.txt', 15, 1]
  ];
  for (const [name, daysAgo, size] of fixtures) {
    const path = join(dir, name);
    writeFileSync(path, 'x');
    truncateSync(path, size);
    const timestamp = new Date(now - daysAgo * day);
    utimesSync(path, timestamp, timestamp);
  }
  const linkedDir = join(dir, 'pasted-link.txt');
  symlinkSync(dataDir, linkedDir, 'junction');

  const file = await sendBinding(pasteBinding, pasteMethod, { base64: 'dGVzdA==' });
  assert.deepEqual(readdirSync(dir).sort(), [file.name, 'pasted-link.txt', 'pasted-recent.txt', 'unrelated.txt'].sort());
  assert.equal(readFileSync(file.path, 'utf8'), 'test');
  assert.equal(readFileSync(join(linkedDir, 'Downloads sample.png'), 'utf8'), 'sample');
});

test('Saving pasted text rejects a linked destination directory', async t => {
  const { dataDir, sendBinding } = await startHost(t, {
    settings: { pasteCollapse: true },
    evaluateProbe: () => ({ result: { value: { isHub: true } } })
  });
  const target = join(dataDir, 'other-directory');
  mkdirSync(target);
  symlinkSync(target, join(dataDir, 'pasted-text'), 'junction');

  assert.match((await sendBinding(pasteBinding, pasteMethod, { base64: 'dGVzdA==' })).error, /目录无效/);
  assert.deepEqual(readdirSync(target), []);
});

test('Issue #264: pricedSession computes cacheSavingsUsd and multi-model breakdown while hiding single-model breakdown and aux calls', () => {
  const rates = [
    { model: 'gemini-4-neon', input: 3, cache: 0.15, output: 15 },
    { model: 'gemini-4-hydrogen', input: 1.5, cache: 0.075, output: 7.5 }
  ];
  const multiParsed = {
    turns: [{ stepIndexStart: 0, stepIndexEnd: 10 }],
    requests: [
      { stepIndex: 1, model: 'Gemini 4 Neon (High)', inputTokens: 10_000, cacheReadTokens: 400_000, outputTokens: 1_000, tpsMode: 'stream', streamingMs: 10_000, tpsDurationMs: 10_000, durationMs: 10_500, tps: 100 },
      { stepIndex: 2, model: 'Gemini 4 Neon (Medium)', inputTokens: 5_000, cacheReadTokens: 200_000, outputTokens: 500, tpsMode: 'stream', streamingMs: 5_000, tpsDurationMs: 5_000, durationMs: 5_400, tps: 100 },
      { stepIndex: 3, model: 'Gemini 4 Hydrogen (High)', inputTokens: 20_000, cacheReadTokens: 100_000, outputTokens: 2_000, tpsMode: 'stream', streamingMs: 10_000, tpsDurationMs: 10_000, durationMs: 10_300, tps: 200 },
      { stepIndex: 4, kind: 'compaction', role: 'compaction', model: 'Gemini 4 Hydrogen (High)', inputTokens: 50_000, cacheReadTokens: 100_000, outputTokens: 400, durationMs: 20_000, tps: 20 }
    ]
  };
  const priced = pricedSession(multiParsed, rates, { pricingMode: 'standard' });
  // Cache savings spans all priced requests including compaction: Neon 600k * 2.85 + Hydrogen 200k * 1.425 = 1.71 + 0.285 = 1.995
  assert.ok(Math.abs(priced.cacheSavingsUsd - 1.995) < 1e-9, `expected 1.995, got ${priced.cacheSavingsUsd}`);

  // Model breakdown merges Neon (High) + Neon (Medium), excludes compaction aux request, sorts by totalTokens desc
  assert.equal(priced.modelBreakdown.length, 2);
  assert.equal(priced.modelBreakdown[0].id, 'gemini-4-neon');
  assert.equal(priced.modelBreakdown[0].shortName, 'Neon');
  assert.equal(priced.modelBreakdown[0].requestCount, 2);
  assert.equal(priced.modelBreakdown[0].totalTokens, 616_500);
  assert.equal(priced.modelBreakdown[0].avgTps, 100);
  const expectedNeonCost = (15_000 * 3 + 600_000 * 0.15 + 1_500 * 15) / 1e6;
  assert.ok(Math.abs(priced.modelBreakdown[0].costUsd - expectedNeonCost) < 1e-9);

  assert.equal(priced.modelBreakdown[1].id, 'gemini-4-hydrogen');
  assert.equal(priced.modelBreakdown[1].shortName, 'Hydrogen');
  assert.equal(priced.modelBreakdown[1].requestCount, 1);
  assert.equal(priced.modelBreakdown[1].totalTokens, 122_000);
  assert.equal(priced.modelBreakdown[1].avgTps, 200);

  // Single-model session (even with an aux compaction on another model) keeps modelBreakdown empty
  const singleParsed = {
    turns: [{ stepIndexStart: 0, stepIndexEnd: 10 }],
    requests: [
      { stepIndex: 1, model: 'Gemini 4 Neon (High)', inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 500, tps: 90 },
      { stepIndex: 2, model: 'Gemini 4 Neon (Low)', inputTokens: 5_000, cacheReadTokens: 0, outputTokens: 300, tps: 95 },
      { stepIndex: 3, kind: 'compaction', role: 'compaction', model: 'Gemini 4 Hydrogen (High)', inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 300, tps: 20 }
    ]
  };
  const singlePriced = pricedSession(singleParsed, rates, { pricingMode: 'standard' });
  assert.deepEqual(singlePriced.modelBreakdown, []);
  assert.equal(singlePriced.cacheSavingsUsd, 0);
});

test('native-host proxy allowlist RPCs hot-reload router on settings changes, expose router status, and ensure/stop router on relaunch', async t => {
  const net = await import('node:net');
  const { createSettingsStore, exportSettingsPayload } = await import('../lib/settings.mjs');

  const upstreamServer = net.createServer(sock => sock.end());
  await new Promise(resolveListen => upstreamServer.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise(resolveClose => upstreamServer.close(() => resolveClose())));
  const openPort = upstreamServer.address().port;
  const openProxyUrl = `http://127.0.0.1:${openPort}`;

  const closedServer = net.createServer();
  await new Promise(resolveListen => closedServer.listen(0, '127.0.0.1', resolveListen));
  const closedPort = closedServer.address().port;
  await new Promise(resolveClose => closedServer.close(() => resolveClose()));
  const closedProxyUrl = `http://127.0.0.1:${closedPort}`;

  let settingsStore;
  const reloadCalls = [];
  const ensureCalls = [];
  const stopCalls = [];
  const relaunchCalls = [];
  let fakeRouterState = {
    id: 'agy-powertools-proxy-router',
    pid: process.pid,
    host: '127.0.0.1',
    port: 54321,
    url: 'http://127.0.0.1:54321',
    token: 'c'.repeat(48)
  };
  let probeReply = {
    ok: true,
    pid: process.pid,
    port: 54321,
    url: 'http://127.0.0.1:54321',
    ruleMode: 'allowlist',
    allowlist: '.google.com',
    displayUpstream: openProxyUrl,
    reloadedAt: 123456
  };
  let ensureResult = { ok: true, url: 'http://127.0.0.1:54321', port: 54321, pid: process.pid };
  let relaunchResult = { scheduled: true, confirmed: true, proxyActive: true };

  const dataDirFixture = mkdtempSync(join(tmpdir(), 'agy-host-proxy-settings-'));
  t.after(() => rmSync(dataDirFixture, { recursive: true, force: true }));
  settingsStore = createSettingsStore(dataDirFixture);
  settingsStore.set({
    enabled: true,
    proxyEnabled: true,
    proxyUrl: openProxyUrl,
    proxyRuleMode: 'allowlist',
    proxyAllowlist: '.google.com'
  });

  const { rpc } = await startHost(t, {
    evaluateProbe: () => ({ result: { value: { isHub: true } } }),
    platform: 'darwin',
    env: {
      HTTPS_PROXY: 'http://127.0.0.1:54321',
      AGY_POWERTOOLS_PROXY_SPEC: `router|${openProxyUrl}|allowlist|auto`
    },
    options: {
      settings: settingsStore,
      scheduleRelaunch: opts => {
        relaunchCalls.push(opts);
        return relaunchResult;
      },
      verifyRelaunch: async scheduled => scheduled,
      proxyRouter: {
        readState: () => fakeRouterState,
        probe: async () => probeReply,
        reload: async dir => { reloadCalls.push(dir); return { ok: true, running: true }; },
        ensure: async opts => { ensureCalls.push(opts); return ensureResult; },
        stop: async dir => { stopCalls.push(dir); return { ok: true, stopped: true }; }
      }
    }
  });

  // 1. proxy.status includes router health info in router mode
  const status1 = await rpc('proxy.status', '');
  assert.equal(status1.reason, 'active');
  assert.equal(status1.usesLocalRouter, true);
  assert.equal(status1.routerActive, true);
  assert.equal(status1.router.running, true);
  assert.equal(status1.router.healthy, true);
  assert.equal(status1.router.portMatch, true);
  assert.equal(status1.router.port, 54321);
  assert.equal(status1.router.allowlist, '.google.com');

  // 1b. proxy.status attempts single in-place same-port recovery when router is down; falls back to router-down if unavailable
  const savedProbeReply = probeReply;
  const savedRouterState = fakeRouterState;
  const savedEnsureResult = ensureResult;
  probeReply = { ok: false, error: 'connection-refused' };
  ensureResult = { ok: false, error: 'preferred-port-unavailable' };
  const statusCrashed = await rpc('proxy.status', '');
  assert.equal(statusCrashed.active, false);
  assert.equal(statusCrashed.mismatch, true);
  assert.equal(statusCrashed.reason, 'router-down');
  assert.equal(statusCrashed.router.running, false);
  assert.equal(statusCrashed.router.healthy, false);
  assert.equal(ensureCalls.length, 1);
  assert.equal(ensureCalls[0].preferredPort, 54321);
  assert.equal(ensureCalls[0].strictPort, true);
  assert.equal(relaunchCalls.length, 0);

  // Subsequent poll on same port does NOT retry in-place ensure in a loop
  const statusCrashed2 = await rpc('proxy.status', '');
  assert.equal(statusCrashed2.reason, 'router-down');
  assert.equal(ensureCalls.length, 1);

  fakeRouterState = { ...savedRouterState, port: 59999, url: 'http://127.0.0.1:59999' };
  probeReply = { ...savedProbeReply, port: 59999, url: 'http://127.0.0.1:59999' };
  const statusPortMismatch = await rpc('proxy.status', '');
  assert.equal(statusPortMismatch.active, false);
  assert.equal(statusPortMismatch.mismatch, true);
  assert.equal(statusPortMismatch.reason, 'router-down');
  assert.equal(statusPortMismatch.router.running, true);
  assert.equal(statusPortMismatch.router.portMatch, false);
  assert.equal(statusPortMismatch.router.healthy, false);

  // Successful in-place recovery on a fresh host revives on the exact same port with zero relaunch
  let recoveredAlive = false;
  const recoverEnsureCalls = [];
  const { rpc: rpcRecover } = await startHost(t, {
    evaluateProbe: () => ({ result: { value: { isHub: true } } }),
    platform: 'darwin',
    env: {
      HTTPS_PROXY: 'http://127.0.0.1:54321',
      AGY_POWERTOOLS_PROXY_SPEC: `router|${openProxyUrl}|allowlist|auto`
    },
    options: {
      settings: settingsStore,
      scheduleRelaunch: () => assert.fail('must not relaunch when in-place recovery succeeds'),
      proxyRouter: {
        readState: () => (recoveredAlive ? savedRouterState : null),
        probe: async () => (recoveredAlive ? savedProbeReply : { ok: false }),
        ensure: async opts => {
          recoverEnsureCalls.push(opts);
          recoveredAlive = true;
          return { ok: true, port: 54321, url: 'http://127.0.0.1:54321', pid: process.pid };
        },
        reload: async () => ({ ok: true }),
        stop: async () => ({ ok: true })
      }
    }
  });
  const recoveredStatus = await rpcRecover('proxy.status', '');
  assert.equal(recoverEnsureCalls.length, 1);
  assert.equal(recoverEnsureCalls[0].preferredPort, 54321);
  assert.equal(recoverEnsureCalls[0].strictPort, true);
  assert.equal(recoveredStatus.active, true);
  assert.equal(recoveredStatus.mismatch, false);
  assert.equal(recoveredStatus.reason, 'active');
  assert.equal(recoveredStatus.router.healthy, true);

  fakeRouterState = savedRouterState;
  probeReply = savedProbeReply;
  ensureResult = savedEnsureResult;
  ensureCalls.length = 0;

  // 2. settings.set editing proxyAllowlist triggers non-blocking router reload without mismatch
  await rpc('settings.set', '', { settings: { proxyAllowlist: '.google.com,.googleapis.com' } });
  await new Promise(r => setImmediate(r));
  assert.equal(reloadCalls.length, 1);
  const statusAfterEdit = await rpc('proxy.status', '');
  assert.equal(statusAfterEdit.reason, 'active');
  assert.equal(statusAfterEdit.mismatch, false);

  // Non-proxy settings change does NOT reload router
  await rpc('settings.set', '', { settings: { language: 'en' } });
  await new Promise(r => setImmediate(r));
  assert.equal(reloadCalls.length, 1);

  // 3. settings.import changing proxyRuleMode / proxyAllowlist triggers reload
  const importPayload = exportSettingsPayload({
    ...settingsStore.get(),
    proxyRuleMode: 'allowlist',
    proxyAllowlist: '.github.com'
  });
  const importRes = await rpc('settings.import', '', { payload: importPayload });
  assert.equal(importRes.settings.proxyAllowlist, '.github.com');
  await new Promise(r => setImmediate(r));
  assert.equal(reloadCalls.length, 2);

  // 4. proxy.relaunch in router mode checks upstream reachability first
  settingsStore.set({ proxyUrl: closedProxyUrl });
  const unreachableRes = await rpc('proxy.relaunch', '', { force: false });
  assert.equal(unreachableRes.ok, false);
  assert.equal(unreachableRes.portUnreachable, true);
  assert.equal(ensureCalls.length, 0);
  assert.equal(relaunchCalls.length, 0);

  // 5. proxy.relaunch with reachable upstream ensures router and forwards routerUrl to relaunch
  settingsStore.set({ proxyUrl: openProxyUrl });
  const relaunchRouterRes = await rpc('proxy.relaunch', '', { force: false });
  assert.equal(relaunchRouterRes.ok, true);
  assert.equal(relaunchRouterRes.usesRouter, true);
  assert.equal(relaunchRouterRes.routerUrl, 'http://127.0.0.1:54321');
  assert.equal(ensureCalls.length, 1);
  assert.equal(relaunchCalls.length, 1);
  assert.equal(relaunchCalls[0].proxy.routerUrl, 'http://127.0.0.1:54321');
  assert.equal(stopCalls.length, 0);

  // 6. proxy.relaunch returns routerError cleanly when ensure fails
  ensureResult = { ok: false, error: 'router-start-timeout' };
  const routerErrRes = await rpc('proxy.relaunch', '', { force: true });
  assert.equal(routerErrRes.ok, false);
  assert.equal(routerErrRes.routerError, true);
  assert.equal(relaunchCalls.length, 1);
  ensureResult = { ok: true, url: 'http://127.0.0.1:54321', port: 54321, pid: process.pid };

  // 7. Switching away from router mode (e.g. settings.reset -> bypass & proxyEnabled:false) reloads on reset and stops stale router on relaunch
  await rpc('settings.reset', '');
  await new Promise(r => setImmediate(r));
  assert.equal(reloadCalls.length, 3);

  // Wait out relaunchPendingUntil guard by creating a fresh host or verifying blocked relaunch does not stop router
  const { rpc: rpc2 } = await startHost(t, {
    evaluateProbe: () => ({ result: { value: { isHub: true } } }),
    platform: 'darwin',
    env: {},
    options: {
      settings: settingsStore,
      scheduleRelaunch: () => relaunchResult,
      verifyRelaunch: async scheduled => scheduled,
      proxyRouter: {
        readState: () => fakeRouterState,
        probe: async () => probeReply,
        reload: async dir => { reloadCalls.push(dir); return { ok: true, running: true }; },
        ensure: async opts => { ensureCalls.push(opts); return ensureResult; },
        stop: async dir => { stopCalls.push(dir); return { ok: true, stopped: true }; }
      }
    }
  });
  relaunchResult = { scheduled: false, confirmed: false, manualRestartRequired: true, reason: 'relaunch-blocked' };
  const blockedRes = await rpc2('proxy.relaunch', '', { force: true });
  assert.equal(blockedRes.ok, false);
  assert.equal(stopCalls.length, 0, 'must not stop router if relaunch was blocked');

  relaunchResult = { scheduled: true, confirmed: true, proxyActive: false };
  const disableRes = await rpc2('proxy.relaunch', '', { force: true });
  assert.equal(disableRes.ok, true);
  assert.equal(disableRes.usesRouter, false);
  assert.equal(stopCalls.length, 1, 'must stop stale router when relaunching out of router mode');

  // Plain disabled/bypass status omits router field
  const plainStatus = await rpc2('proxy.status', '');
  assert.equal(plainStatus.router, undefined);
});
