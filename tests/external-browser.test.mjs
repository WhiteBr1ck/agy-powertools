import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import {
  createExternalBrowserService, detectExternalBrowsers, EXTERNAL_BROWSER_DEFAULTS, EXTERNAL_BROWSER_TOOLS,
  isValidExternalBrowserCdpUrl, isValidExternalBrowserPageUrl, readExternalBrowserSettings
} from '../lib/external-browser.mjs';
import { createSettingsStore, exportSettingsPayload, NON_PORTABLE_SETTING_KEYS } from '../lib/settings.mjs';
import { executeWorkspaceTool, getWorkspaceToolDefinitions } from '../lib/external-agent.mjs';

function tempData(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-browser-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('loopback CDP URL and HTTP page validation fail closed', () => {
  for (const url of ['', 'http://127.0.0.1:9222', 'https://localhost:9222', 'http://127.0.0.2:9222', 'http://[::1]:9222', 'ws://localhost:9222/devtools/browser/test']) {
    assert.equal(isValidExternalBrowserCdpUrl(url), true, url);
  }
  for (const url of [
    null, 'http://localhost:65536', 'http://localhost@outside.test', 'http://outside.test@localhost',
    'http://localhost.outside.test', 'http://192.168.1.2:9222', 'http://8.8.8.8', 'http://127.1',
    'http://0x7f000001', 'http://127.0.0.01', 'http://127.0.0.256', 'http://[::2]:9222', 'http://local\nhost', 'http://localhost\\@outside.test',
    'http://localhost/#suffix', 'http://localhost/path\u0085', 'http://localhost/path\u2029', 'file://localhost/tmp'
  ]) assert.equal(isValidExternalBrowserCdpUrl(url), false, String(url));

  assert.equal(isValidExternalBrowserPageUrl('https://example.test/path?q=1#id'), true);
  for (const url of ['https://a\tb.test', 'http://', 'http:example.test', 'http://user:pass@example.test',
    'javascript:alert(1)', 'file:///tmp/a', 'data:text/plain,hello', 'ws://example.test', '//example.test']) {
    assert.equal(isValidExternalBrowserPageUrl(url), false, url);
  }
});

test('all six settings default safely, validate, and stay local', t => {
  const dataDir = tempData(t);
  const store = createSettingsStore(dataDir);
  assert.deepEqual(readExternalBrowserSettings(dataDir), EXTERNAL_BROWSER_DEFAULTS);
  const settings = store.set({
    externalBrowserEnabled: true,
    externalBrowserDriver: 'chromium-cdp',
    externalBrowserPermission: 'interactive',
    externalBrowserDefaultRule: true,
    externalBrowserExposeToSubagents: true,
    externalBrowserCdpUrl: 'ws://[::1]:9222/devtools/browser/abc'
  });
  const exported = exportSettingsPayload(settings);
  for (const key of Object.keys(EXTERNAL_BROWSER_DEFAULTS)) {
    assert.ok(NON_PORTABLE_SETTING_KEYS.has(key));
    assert.equal(Object.hasOwn(exported.settings, key), false);
    assert.equal(readExternalBrowserSettings(dataDir)[key], settings[key]);
  }
  for (const settings of [{ externalBrowserDriver: 'shell' }, { externalBrowserPermission: 'admin' },
    { externalBrowserCdpUrl: 'http://192.168.0.1:9222' }, { externalBrowserExposeToSubagents: 'true' }]) {
    assert.throws(() => store.set(settings));
  }
});

test('driver detection uses executable paths across supported platforms', () => {
  const home = join(tmpdir(), 'fake-home');
  const ego = join(home, '.local', 'bin', 'ego-browser');
  const chrome = join(home, '.local', 'bin', 'chrome-use');
  const edge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  const result = detectExternalBrowsers({
    platform: 'darwin', home, existsFn: path => [ego, chrome, edge].includes(path),
    execFn: (cmd, [name], options) => {
      assert.equal(cmd, 'which');
      assert.equal(options.shell, false);
      return { status: name === 'chrome-use' ? 0 : 1, stdout: chrome + '\n' };
    }
  });
  assert.equal(result['ego-browser'].executable, ego);
  assert.equal(result['chrome-use'].executable, chrome);
  assert.equal(result['chromium-cdp'].executable, edge);
  const winRoot = win32.join('C:\\', 'Program Files');
  const brave = win32.join(winRoot, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe');
  const notFound = () => ({ status: 1 });
  const windows = detectExternalBrowsers({
    platform: 'win32', home: winRoot, env: { ProgramFiles: winRoot },
    existsFn: path => path === brave, execFn: notFound
  });
  assert.equal(windows['chromium-cdp'].executable, brave);
  assert.equal(windows['ego-browser'].available, false);
  const linux = detectExternalBrowsers({
    platform: 'linux', home, existsFn: () => false, execFn: notFound, cdpUrl: 'http://localhost:9222'
  });
  assert.equal(linux['chromium-cdp'].available, true);
  assert.equal(linux['chromium-cdp'].installed, false);
});

const detected = driver => () => ({ [driver]: { available: true, installed: true, executable: driver } });

test('disabled and read-only guards return before probing or driving a browser', async t => {
  const dataDir = tempData(t);
  const settings = createSettingsStore(dataDir);
  const forbidden = () => assert.fail('Driver should not be probed or invoked');
  const service = createExternalBrowserService({ dataDir, detect: forbidden, run: forbidden, subagent: true });
  assert.equal((await service.open({ url: 'https://example.test' })).code, 'browser-disabled');
  settings.set({ externalBrowserEnabled: true });
  assert.equal((await service.act({ action: 'click', ref: '@e1' })).code, 'browser-disabled');
  settings.set({ externalBrowserExposeToSubagents: true });
  assert.equal((await service.act({ action: 'click', ref: '@e1' })).code, 'browser-read-only');
  const browserNames = value => getWorkspaceToolDefinitions('read-only', { browserSettings: value })
    .map(tool => tool.name).filter(name => name.startsWith('browser_'));
  assert.deepEqual(browserNames({ externalBrowserEnabled: true }), []);
  assert.deepEqual(browserNames({ externalBrowserExposeToSubagents: true }), []);
  assert.deepEqual(browserNames(settings.get()), EXTERNAL_BROWSER_TOOLS.map(tool => tool.name));
  assert.equal((await executeWorkspaceTool({ name: 'browser_act', browserService: service })).code, 'browser-read-only');
  settings.set({ externalBrowserExposeToSubagents: false });
  assert.equal((await executeWorkspaceTool({ name: 'browser_status', browserService: service })).code, 'browser-disabled');
});

test('chrome-use isolates task names and sends values over stdin without accepting flag injection', async t => {
  const dataDir = tempData(t);
  const settings = createSettingsStore(dataDir);
  settings.set({ externalBrowserEnabled: true, externalBrowserPermission: 'interactive' });
  const commands = [];
  const service = createExternalBrowserService({
    dataDir, detect: detected('chrome-use'),
    run: async (_exe, argv, { input }) => {
      const [sessionFlag, scope, jsonFlag, ...command] = argv;
      assert.equal(sessionFlag, '--session');
      assert.equal(jsonFlag, '--json');
      commands.push({ scope, command, input });
      if (command[0] === 'screenshot') writeFileSync(command[1], 'png');
      const values = { url: 'https://example.test/', title: 'Example', snapshot: 'example [ref=e1]' };
      return JSON.stringify({ success: true, data: values });
    }
  });
  assert.equal((await service.open({ url: 'file:///tmp/a' })).code, 'browser-invalid-url');
  assert.equal((await service.open({ url: 'https://example.test', space: '../invalid' })).code, 'browser-invalid-space');
  assert.equal(commands.length, 0);
  await service.open({ url: 'https://example.test' }, { scope: 'one' });
  await service.open({ url: 'https://example.test' }, { scope: 'two' });
  assert.notEqual(commands[0].scope, commands[2].scope);
  assert.deepEqual((await service.status({}, { scope: 'one' })).spaces, [{ space: 'default', driver: 'chrome-use' }]);
  assert.equal((await service.snapshot({}, { scope: 'one' })).text, 'example [ref=e1]');
  assert.equal((await service.act({ action: 'click', selector: ' --profile' }, { scope: 'one' })).code, 'browser-invalid-action');
  assert.equal((await service.act({ action: 'eval' }, { scope: 'one' })).code, 'browser-invalid-action');
  const value = '--file\nsecond line';
  assert.equal((await service.act({ action: 'fill', ref: '@e1', value }, { scope: 'one' })).ok, true);
  assert.deepEqual(commands.at(-1).command, ['fill', '@e1', '--stdin']);
  assert.equal(commands.at(-1).input, value);
  const screenshot = await service.screenshot({}, { scope: 'one' });
  assert.ok(screenshot.path.startsWith(join(dataDir, 'browser-screenshots', 'capture-')));
  assert.equal(readFileSync(screenshot.path, 'utf8'), 'png');
  assert.equal((await service.closeSpace({}, { scope: 'one' })).ok, true);
  assert.deepEqual(commands.at(-1).command, ['close']);
  assert.deepEqual((await service.status({}, { scope: 'one' })).spaces, []);
});

test('ego uses the nodejs script over stdin with an encoded parameter payload', async t => {
  const dataDir = tempData(t);
  const seen = [];
  const service = createExternalBrowserService({
    dataDir, readSettings: () => ({ ...EXTERNAL_BROWSER_DEFAULTS, externalBrowserEnabled: true }),
    detect: detected('ego-browser'),
    run: async (command, args, { input }) => {
      const payload = JSON.parse(input.slice('const input = '.length, input.indexOf('\n') - 1));
      seen.push({ command, args, payload });
      return 'diagnostic text\nAGY_BROWSER_RESULT {"url":"https://example.test/"}';
    }
  });
  const url = 'https://example.test/?query=${alert(1)}';
  assert.equal((await service.open({ url })).ok, true);
  assert.equal(seen[0].command, 'ego-browser');
  assert.deepEqual(seen[0].args, ['nodejs']);
  assert.equal(seen[0].payload.args.url, new URL(url).href);
  assert.equal(seen[0].payload.operation, 'open');
});

test('CDP owns only its created tab, guards debugger addresses, and uses a dedicated profile for login', async t => {
  const dataDir = tempData(t);
  const origin = 'http://127.0.0.1:9222';
  const wsOrigin = 'ws://127.0.0.1:9222';
  const browserPath = '/devtools/browser/managed';
  const targetPath = '/devtools/page/owned';
  let pageUrl = 'about:blank';
  let targetSocket = wsOrigin + targetPath;
  const requests = [];
  const cdp = [];
  let spawned;
  const settings = createSettingsStore(dataDir);
  settings.set({ externalBrowserEnabled: true, externalBrowserDriver: 'chromium-cdp', externalBrowserCdpUrl: origin });

  class Socket extends EventTarget {
    readyState = 0;
    constructor(url) {
      super();
      assert.ok([wsOrigin + browserPath, wsOrigin + targetPath].includes(url));
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      cdp.push({ method, params });
      if (method === 'Page.navigate') pageUrl = params.url;
      const results = {
        'Page.getFrameTree': { frameTree: { frame: { id: 'root' } } },
        'Page.createIsolatedWorld': { executionContextId: 1 },
        'Runtime.evaluate': { result: { value: { title: 'Example', url: pageUrl, text: 'Hello' } } },
        'Page.captureScreenshot': { data: Buffer.from('png').toString('base64') }
      };
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ id, result: results[method] ?? {} })
      })));
    }
  }

  const service = createExternalBrowserService({
    dataDir, detect: detected('chromium-cdp'), WebSocketImpl: Socket,
    fetcher: async (url, { method, redirect }) => {
      assert.equal(url.origin, origin);
      assert.equal(redirect, 'error');
      requests.push([method, url.pathname]);
      if (url.pathname === '/json/version') return Response.json({ webSocketDebuggerUrl: wsOrigin + browserPath });
      if (url.pathname === '/json/new') return Response.json({ id: 'owned' });
      if (url.pathname === '/json/list') return Response.json([
        { id: 'user-tab', type: 'page', url: 'https://user.test/', webSocketDebuggerUrl: wsOrigin + '/devtools/page/user-tab' },
        { id: 'owned', type: 'page', url: pageUrl, webSocketDebuggerUrl: targetSocket }
      ]);
      if (url.pathname === '/json/close/owned') return new Response('closed');
      assert.fail(url.href);
    },
    spawnFn: (exe, args, options) => {
      spawned = { exe, args, options };
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit('spawn'));
      return child;
    }
  });

  assert.equal((await service.testConnection()).ok, true);
  assert.equal(cdp[0].method, 'Browser.getVersion');
  assert.equal((await service.open({ url: 'https://example.test/' })).ok, true);
  assert.ok(requests.some(([method, path]) => method === 'PUT' && path === '/json/new'));
  assert.equal((await service.snapshot()).text, 'Hello');
  pageUrl = 'file:///private/example';
  assert.equal((await service.snapshot()).ok, false);
  pageUrl = 'https://example.test/';
  targetSocket = 'ws://outside.test:9222' + targetPath;
  assert.equal((await service.snapshot()).ok, false);
  targetSocket = wsOrigin + targetPath;
  const screenshot = await service.screenshot();
  assert.equal(readFileSync(screenshot.path, 'utf8'), 'png');
  settings.set({ externalBrowserPermission: 'interactive' });
  assert.equal((await service.act({ action: 'press', key: 'Enter' })).ok, true);
  assert.equal(cdp.at(-1).method, 'Input.dispatchKeyEvent');
  assert.equal((await service.closeSpace()).ok, true);
  assert.deepEqual(requests.at(-1), ['GET', '/json/close/owned']);

  settings.set({ externalBrowserCdpUrl: '' });
  const profileDir = join(dataDir, 'browser-profile');
  mkdirSync(profileDir);
  writeFileSync(join(profileDir, 'DevToolsActivePort'), `9222\n${browserPath}`);
  assert.equal((await service.launchProfileForLogin()).ok, true);
  assert.equal(spawned.options.shell, false);
  assert.ok(spawned.args.includes(`--user-data-dir=${profileDir}`));
  assert.ok(spawned.args.includes('--remote-debugging-port=0'));
  assert.ok(spawned.args.includes('--new-window'));
});

test('CDP preserves the TLS hostname and stops at mismatched WebSocket origins', async t => {
  const dataDir = tempData(t);
  let versionEndpoint = 'wss://localhost:9222/devtools/browser/id';
  let socketOpened = false;
  class Socket extends EventTarget {
    readyState = 1;
    constructor(url) {
      super();
      assert.equal(url, versionEndpoint);
      socketOpened = true;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(data) {
      const { id } = JSON.parse(data);
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ id, result: {} })
      })));
    }
    close() {}
  }
  const service = createExternalBrowserService({
    dataDir, detect: detected('chromium-cdp'), WebSocketImpl: Socket,
    readSettings: () => ({
      ...EXTERNAL_BROWSER_DEFAULTS, externalBrowserEnabled: true,
      externalBrowserCdpUrl: 'https://localhost:9222'
    }),
    fetcher: async url => {
      assert.equal(url.href, 'https://localhost:9222/json/version');
      return Response.json({ webSocketDebuggerUrl: versionEndpoint });
    }
  });
  assert.equal((await service.testConnection()).ok, true);
  assert.equal(socketOpened, true);
  socketOpened = false;
  versionEndpoint = 'wss://localhost:9223/devtools/browser/id';
  assert.equal((await service.testConnection()).code, 'browser-connection-failed');
  assert.equal(socketOpened, false);
});

test('stdio MCP re-reads both toggles and the permission for every request', async t => {
  const dataDir = tempData(t);
  const settings = createSettingsStore(dataDir);
  const child = spawn(process.execPath, ['scripts/external-browser-mcp.mjs', '--subagent'], {
    env: { ...process.env, PLUGIN_DATA: dataDir }, stdio: ['pipe', 'pipe', 'inherit'], shell: false
  });
  const lines = createInterface({ input: child.stdout });
  let id = 0;
  async function request(method, params = {}) {
    const next = once(lines, 'line');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const [line] = await next;
    const reply = JSON.parse(line);
    assert.equal(reply.id, id);
    assert.ok(reply.result);
    return reply.result;
  }
  const action = async () => JSON.parse((await request('tools/call', {
    name: 'browser_act', arguments: { action: 'click', ref: 'button' }
  })).content[0].text);
  try {
    assert.equal((await request('initialize', { protocolVersion: '2024-11-05' })).protocolVersion, '2024-11-05');
    assert.deepEqual((await request('tools/list')).tools, []);
    assert.equal((await action()).code, 'browser-disabled');
    settings.set({ externalBrowserEnabled: true });
    assert.equal((await action()).code, 'browser-disabled');
    settings.set({ externalBrowserExposeToSubagents: true });
    assert.equal((await request('tools/list')).tools.length, 6);
    assert.equal((await action()).code, 'browser-read-only');
    settings.set({ externalBrowserExposeToSubagents: false });
    assert.equal((await action()).code, 'browser-disabled');
    assert.equal(existsSync(join(dataDir, 'browser-profile')), false);
  } finally {
    const exited = once(child, 'exit');
    child.stdin.end();
    await exited;
    lines.close();
  }
});

test('Ego Lite driver parses AGY_BROWSER_RESULT written to stderr by ego-browser nodejs', async t => {
  if (process.platform === 'win32') return;
  const dataDir = tempData(t);
  const fakeBin = join(dataDir, 'fake-ego-browser');
  writeFileSync(fakeBin, [
    '#!/usr/bin/env node',
    'process.stderr.write(\'AGY_BROWSER_RESULT {"url":"https://example.com/","title":"Example Domain","text":"Hello"}\\n\');'
  ].join('\n'), { mode: 0o755 });
  const service = createExternalBrowserService({
    dataDir,
    readSettings: () => ({ ...EXTERNAL_BROWSER_DEFAULTS, externalBrowserEnabled: true, externalBrowserDriver: 'ego-browser' }),
    detect: () => ({
      'ego-browser': { available: true, installed: true, executable: fakeBin },
      'chrome-use': { available: false, installed: false, executable: null },
      'chromium-cdp': { available: false, installed: false, executable: null }
    })
  });
  const opened = await service.open({ url: 'https://example.com', space: 'stderr-test' });
  assert.equal(opened.ok, true, opened.error);
  assert.equal(opened.url, 'https://example.com/');
  const snap = await service.snapshot({ space: 'stderr-test' });
  assert.equal(snap.ok, true, snap.error);
  assert.equal(snap.title, 'Example Domain');
  const closed = await service.closeSpace({ space: 'stderr-test' });
  assert.equal(closed.ok, true, closed.error);
});

test('browser CLI reports explicit timeout error instead of opaque failure when killed silently', async t => {
  if (process.platform === 'win32') return;
  const dataDir = tempData(t);
  const fakeBin = join(dataDir, 'fake-slow-ego');
  writeFileSync(fakeBin, '#!/usr/bin/env node\nsetTimeout(() => {}, 10000);\n', { mode: 0o755 });
  const service = createExternalBrowserService({
    dataDir,
    readSettings: () => ({ ...EXTERNAL_BROWSER_DEFAULTS, externalBrowserEnabled: true, externalBrowserDriver: 'ego-browser' }),
    detect: () => ({
      'ego-browser': { available: true, installed: true, executable: fakeBin },
      'chrome-use': { available: false, installed: false, executable: null },
      'chromium-cdp': { available: false, installed: false, executable: null }
    })
  });
  const res = await service.open({ url: 'https://example.com', space: 'slow-test' }, { signal: AbortSignal.timeout(150) });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Browser CLI command timed out');
});
