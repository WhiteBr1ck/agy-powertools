import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import {
  WINDOWS_PROXY_KEY,
  FIXED_PROXY_PORTS,
  parseWindowsProxyServer,
  parseWindowsProxyEnable,
  parseScutilProxy,
  parseGsettingsProxy,
  buildCandidateList,
  detectProxies
} from '../lib/proxy-detect.mjs';
import { probeProxyConnectivity, httpsRequestThroughProxy } from '../lib/proxy.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';

const noopRunCommand = () => ({ stdout: '', stderr: '', status: 1, error: null });

function startFakeProxyServer(respond) {
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', () => {
      try { socket.write(respond()); } catch { /* ignore */ }
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

test('parseWindowsProxyServer handles every documented shape', () => {
  assert.deepEqual(parseWindowsProxyServer('127.0.0.1:10808'), [
    { protocol: 'http:', host: '127.0.0.1', port: 10808 }
  ]);
  assert.deepEqual(parseWindowsProxyServer('http=127.0.0.1:10808;https=127.0.0.1:10809'), [
    { protocol: 'http:', host: '127.0.0.1', port: 10808 },
    { protocol: 'https:', host: '127.0.0.1', port: 10809 }
  ]);
  assert.deepEqual(parseWindowsProxyServer('socks=127.0.0.1:10808'), [
    { protocol: 'socks5:', host: '127.0.0.1', port: 10808 }
  ]);
  assert.deepEqual(parseWindowsProxyServer('http=a.example.com:1;https=b.example.com:2;socks=c.example.com:3'), [
    { protocol: 'http:', host: 'a.example.com', port: 1 },
    { protocol: 'https:', host: 'b.example.com', port: 2 },
    { protocol: 'socks5:', host: 'c.example.com', port: 3 }
  ]);
  assert.deepEqual(parseWindowsProxyServer('HTTP=127.0.0.1:10808,HTTPS=127.0.0.1:10809'), [
    { protocol: 'http:', host: '127.0.0.1', port: 10808 },
    { protocol: 'https:', host: '127.0.0.1', port: 10809 }
  ]);
  assert.deepEqual(parseWindowsProxyServer('  '), []);
  assert.deepEqual(parseWindowsProxyServer('127.0.0.1:10808'), [
    { protocol: 'http:', host: '127.0.0.1', port: 10808 }
  ]);
  assert.deepEqual(parseWindowsProxyServer('ProxyServer    REG_SZ    127.0.0.1:10808'), [
    { protocol: 'http:', host: '127.0.0.1', port: 10808 }
  ]);
  // A bare IPv6 literal has no unambiguous port separator — it must be rejected
  // instead of being split into a garbage host and port.
  assert.deepEqual(parseWindowsProxyServer('::1'), []);
  assert.deepEqual(parseWindowsProxyServer('[::1]:1080'), [
    { protocol: 'http:', host: '::1', port: 1080 }
  ]);
});

test('parseWindowsProxyEnable only accepts an enabled value', () => {
  assert.equal(parseWindowsProxyEnable('    ProxyEnable    REG_DWORD    0x1'), true);
  assert.equal(parseWindowsProxyEnable('    ProxyEnable    REG_DWORD    0x0'), false);
  assert.equal(parseWindowsProxyEnable('0x1'), true);
  assert.equal(parseWindowsProxyEnable(''), false);
});

test('parseScutilProxy reads macOS system proxies', () => {
  const output = [
    '<dictionary> {',
    '  ExceptionsList : <array> {',
    '  }',
    '  HTTPEnable : 1',
    '  HTTPProxy : 127.0.0.1',
    '  HTTPPort : 7890',
    '  HTTPSEnable : 1',
    '  HTTPSProxy : 127.0.0.1',
    '  HTTPSPort : 7890',
    '  SOCKSEnable : 1',
    '  SOCKSProxy : 127.0.0.1',
    '  SOCKSPort : 7890',
    '}'
  ].join('\n');
  assert.deepEqual(parseScutilProxy(output), [
    { protocol: 'http:', host: '127.0.0.1', port: 7890 },
    { protocol: 'https:', host: '127.0.0.1', port: 7890 },
    { protocol: 'socks5:', host: '127.0.0.1', port: 7890 }
  ]);
  const disabled = output.replace('HTTPEnable : 1', 'HTTPEnable : 0');
  const parsed = parseScutilProxy(disabled);
  assert.equal(parsed.some(item => item.protocol === 'http:'), false);
  assert.equal(parsed.length, 2);
});

test('parseGsettingsProxy normalizes quoted gsettings values', () => {
  assert.deepEqual(
    parseGsettingsProxy([
      { scheme: 'http', host: "'127.0.0.1'", port: '7890' },
      { scheme: 'socks', host: "'127.0.0.1'", port: '1080' }
    ]),
    [
      { protocol: 'http:', host: '127.0.0.1', port: 7890 },
      { protocol: 'socks5:', host: '127.0.0.1', port: 1080 }
    ]
  );
  assert.deepEqual(parseGsettingsProxy([{ scheme: 'http', host: "''", port: '0' }]), []);
});

test('buildCandidateList orders system, env, current and fixed entries and deduplicates', () => {
  const list = buildCandidateList({
    systemProxies: [{ protocol: 'http:', host: '127.0.0.1', port: 7890 }],
    envProxies: ['http://127.0.0.1:7897'],
    currentUrl: 'http://127.0.0.1:10808',
    fixedPorts: [7890, 7897, 10808, 1080, 1081]
  });
  assert.deepEqual(list.map(item => `${item.source}:${item.host}:${item.port}`), [
    'system:127.0.0.1:7890',
    'env:127.0.0.1:7897',
    'current:127.0.0.1:10808',
    'fixed:127.0.0.1:1080',
    'fixed:127.0.0.1:1081'
  ]);
  assert.equal(list.length <= 8, true);
  const capped = buildCandidateList({ fixedPorts: FIXED_PROXY_PORTS });
  assert.equal(FIXED_PROXY_PORTS.length <= 16, true);
  // Every well-known port must stay reachable: a plain slice would let the
  // hand-configured candidates crowd out the tail of the fixed table.
  assert.deepEqual(capped.map(item => item.port), FIXED_PROXY_PORTS);
  const withConfigured = buildCandidateList({
    systemProxies: [{ protocol: 'http:', host: '10.0.0.1', port: 3128 }],
    envProxies: ['http://10.0.0.2:8080'],
    currentUrl: 'http://10.0.0.3:7890',
    fixedPorts: FIXED_PROXY_PORTS
  });
  assert.deepEqual(
    withConfigured.filter(item => item.source === 'fixed').map(item => item.port),
    FIXED_PROXY_PORTS
  );
  assert.equal(new Set(capped.map(item => `${item.host}:${item.port}`)).size, capped.length);
});

test('detection only prescreens literal loopback addresses', async () => {
  const seen = [];
  await detectProxies({
    platform: 'win32',
    env: {},
    currentUrl: '',
    fixedPorts: [7890, 7897],
    runCommand: noopRunCommand,
    checkPort: async url => {
      seen.push(url);
      return { ok: false, reachable: false };
    },
    probe: async () => ({ ok: false, tunnelOk: false }),
    verify: async () => ({ status: 0 })
  });
  assert.equal(seen.length > 0, true);
  for (const url of seen) {
    assert.equal(url.includes('localhost'), false, `must not probe host names: ${url}`);
    assert.equal(url.startsWith('http://127.0.0.1:') || url.startsWith('http://[::1]:'), true, `unexpected prescreen url: ${url}`);
  }
});

test('dead ports never reach the tunnel probe', async () => {
  let probeCalls = 0;
  const result = await detectProxies({
    platform: 'win32',
    env: {},
    currentUrl: '',
    fixedPorts: [7890, 7897],
    runCommand: noopRunCommand,
    checkPort: async () => ({ ok: false, reachable: false, error: 'closed' }),
    probe: async () => {
      probeCalls += 1;
      return { ok: true, tunnelOk: true, latencyMs: 1 };
    },
    verify: async () => ({ status: 200 })
  });
  assert.equal(probeCalls, 0);
  assert.deepEqual(result.candidates, []);
  assert.equal(result.ok, true);
});

test('a probe that never answers cannot hang detection', async () => {
  // The upstream probe bounds its socket with an *idle* timeout, so a peer that trickles
  // bytes stays alive past it. The stage needs its own hard budget, otherwise the button
  // would spin forever.
  const startedAt = Date.now();
  const result = await detectProxies({
    platform: 'win32',
    env: {},
    currentUrl: 'http://127.0.0.1:10808',
    fixedPorts: [],
    runCommand: noopRunCommand,
    checkPort: async () => ({ ok: true, reachable: true, latencyMs: 1 }),
    probe: () => new Promise(() => {}),
    verify: async () => { throw new Error('verification must not be reached'); },
    deadlineMs: 1200,
    probeTimeoutMs: 600
  });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 5000, `detection must return on its own deadline, took ${elapsed}ms`);
  const candidate = result.candidates.find(item => item.port === 10808);
  assert.ok(candidate, 'expected the probed candidate to be reported');
  assert.equal(candidate.tunnelOk, false);
  assert.equal(candidate.usable, false);
  assert.equal(candidate.recommended, false);
  assert.equal(candidate.errorCode, 'timeout');
  assert.equal(candidate.error, 'Detection timed out');
  assert.equal(/[\u4e00-\u9fff]/u.test(candidate.error), false, 'the backend must never return localized wording');
});

test('protocol detection does not confuse an HTTP proxy with SOCKS5', async () => {
  const { server, port } = await startFakeProxyServer(() => 'HTTP/1.1 200 Connection established\r\n\r\n');
  try {
    const http = await probeProxyConnectivity(`http://127.0.0.1:${port}`, { timeoutMs: 3000 });
    assert.equal(http.tunnelOk, true);
    const socks = await probeProxyConnectivity(`socks5://127.0.0.1:${port}`, { timeoutMs: 3000 });
    assert.equal(socks.tunnelOk, false);
  } finally {
    server.close();
  }
});

test('an open port that is not a working proxy is not recommended', async () => {
  const { server, port } = await startFakeProxyServer(() => 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
  try {
    const result = await detectProxies({
      platform: 'win32',
      env: {},
      currentUrl: '',
      fixedPorts: [port],
      runCommand: noopRunCommand,
      checkPort: async () => ({ ok: true, reachable: true, latencyMs: 1 }),
      probe: probeProxyConnectivity,
      verify: httpsRequestThroughProxy
    });
    assert.equal(result.candidates.length, 1);
    const candidate = result.candidates[0];
    assert.equal(candidate.tunnelOk, true);
    assert.equal(candidate.verified, false);
    assert.equal(candidate.recommended, false);
    assert.equal(candidate.usable, true);
  } finally {
    server.close();
  }
});

test('usable implies tunnelOk for every candidate', async () => {
  const result = await detectProxies({
    platform: 'win32',
    env: { HTTP_PROXY: 'http://127.0.0.1:7890' },
    currentUrl: 'http://127.0.0.1:10808',
    fixedPorts: [7897],
    runCommand: noopRunCommand,
    checkPort: async url => ({ ok: url.includes('7890'), reachable: true, latencyMs: 2 }),
    probe: async url => ({ ok: true, tunnelOk: url.startsWith('http://'), latencyMs: 3 }),
    verify: async () => ({ status: 404, ok: false })
  });
  assert.equal(result.candidates.length > 0, true);
  for (const candidate of result.candidates) {
    assert.equal(candidate.usable === true, candidate.tunnelOk === true);
    assert.equal(candidate.recommended, candidate.usable && candidate.verified);
  }
  const recommended = result.candidates.filter(item => item.recommended);
  assert.equal(recommended.length > 0, true);
});

test('the detection payload never carries localized wording', async () => {
  // The upstream probe reports its failures in Chinese. The backend must translate them into a
  // machine readable code plus an English description, otherwise a non-Chinese UI leaks Chinese.
  const chineseFailure = {
    ok: false,
    reachable: true,
    tunnelOk: false,
    error: '代理端口 127.0.0.1:10808 无法连接（ECONNREFUSED），请确认代理软件已启动'
  };
  const result = await detectProxies({
    platform: 'win32',
    env: {},
    currentUrl: 'http://127.0.0.1:10808',
    fixedPorts: [],
    runCommand: noopRunCommand,
    checkPort: async () => ({ ok: true, reachable: true, latencyMs: 1 }),
    probe: async () => chineseFailure,
    verify: async () => { throw new Error('never reached'); }
  });
  const payload = JSON.stringify(result);
  assert.equal(/[\u3400-\u9fff]/u.test(payload), false, `the payload must not contain Chinese: ${payload}`);
  const candidate = result.candidates.find(item => item.port === 10808);
  assert.ok(candidate, 'expected the probed candidate to be reported');
  assert.equal(candidate.errorCode, 'no_usable_protocol');
  assert.equal(candidate.error, 'No usable proxy protocol detected');
  assert.equal(candidate.errorDetail.includes('ECONNREFUSED'), true, 'the technical detail must survive');
  for (const note of result.notes) {
    assert.equal(/[\u3400-\u9fff]/u.test(note), false, `notes must not contain Chinese: ${note}`);
  }
});

test('system proxy entries are detected from the registry and failures never throw', async () => {
  const runCommand = (command, args) => {
    if (command === 'reg.exe' && args.includes('ProxyEnable')) {
      return { stdout: '    ProxyEnable    REG_DWORD    0x1', status: 0 };
    }
    if (command === 'reg.exe' && args.includes('ProxyServer')) {
      return { stdout: '    ProxyServer    REG_SZ    127.0.0.1:10808', status: 0 };
    }
    return { stdout: '', status: 1 };
  };
  const verifyCalls = [];
  const result = await detectProxies({
    platform: 'win32',
    env: {},
    currentUrl: '',
    fixedPorts: [],
    runCommand,
    checkPort: async () => ({ ok: true, reachable: true, latencyMs: 1 }),
    probe: async () => ({ ok: true, tunnelOk: true, latencyMs: 4 }),
    verify: async (targetUrl, proxyUrl, options) => {
      verifyCalls.push({ targetUrl, proxyUrl, options });
      return { status: 404, ok: false };
    }
  });
  assert.equal(verifyCalls.length, 1);
  assert.equal(verifyCalls[0].proxyUrl, 'http://127.0.0.1:10808');
  assert.equal(verifyCalls[0].targetUrl.startsWith('https://'), true);
  assert.equal(verifyCalls[0].options.method, 'GET');
  assert.equal(result.candidates.length, 1);
  const candidate = result.candidates[0];
  assert.equal(candidate.source, 'system');
  assert.equal(candidate.host, '127.0.0.1');
  assert.equal(candidate.port, 10808);
  assert.equal(candidate.protocol, 'http:');
  assert.equal(candidate.url, 'http://127.0.0.1:10808');
  assert.equal(candidate.usable, true);
  assert.equal(candidate.verified, true);
  assert.equal(candidate.recommended, true);
  assert.equal(typeof result.scannedAt, 'string');
  assert.ok(Array.isArray(result.notes));

  const broken = await detectProxies({
    platform: 'win32',
    env: {},
    currentUrl: '',
    fixedPorts: [],
    runCommand: () => { throw new Error('command missing'); },
    checkPort: async () => ({ ok: false }),
    probe: async () => ({ ok: false, tunnelOk: false }),
    verify: async () => ({ status: 0 })
  });
  assert.ok(broken.notes.length > 0);
  assert.deepEqual(broken.candidates, []);
});

test('the windows registry key is not mangled by escape sequences', () => {
  assert.equal(WINDOWS_PROXY_KEY.includes('\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'), true);
});

test('auto detect fills the proxy draft and never writes settings', async () => {
  const componentStates = new Map();
  let activeComponent = 'settings';
  let hookIdx = 0;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'fragment',
    useId: () => 'tip-1',
    useState: init => {
      if (!componentStates.has(activeComponent)) componentStates.set(activeComponent, []);
      const states = componentStates.get(activeComponent);
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], val => { states[i] = typeof val === 'function' ? val(states[i]) : val; }];
    },
    useEffect: () => {},
    useSyncExternalStore: (_, getSnap) => getSnap()
  };
  const dashboardCode = readFileSync(new URL('../lib/dashboard.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const helperCode = readFileSync(new URL('../lib/account-helpers.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const context = vm.createContext({
    React,
    Intl,
    URL,
    window: { addEventListener() {}, removeEventListener() {} },
    location: { pathname: '/' },
    document: { createElement: () => ({ dataset: {}, remove() {} }), head: { append() {} }, querySelector: () => null, addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [], documentElement: { lang: 'en' } },
    setInterval: () => 1,
    clearInterval: () => {},
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    UP: 'row', TP: 'card', VP: 'section', Uy: 'button', XP: 'switch', k0: 'disclosure',
    dq: ({ name }) => ({ type: 'icon', props: { name }, children: [] }),
    Sy: 'tooltip',
    navigator: { clipboard: { writeText: async () => {} } },
    HC: 'popover', IC: 'popover-trigger', JC: 'popover-content',
    kT: 'select', lT: 'select-trigger', mT: 'select-menu', nT: 'select-item'
  });
  vm.runInContext(`(() => { ${dashboardCode}\n${helperCode}\nglobalThis.__agyDashboard = { modelIdentity, timestampToMs, resolveWeeklyQuotaWindow, dateRange, summarizeRequests, subscriptionIdentity, distributionModels }; globalThis.__agyAccounts = { quotaGroupMeta, accountBucketStatus, summarizeAccountQuota, formatRelativeTime, formatResetCountdown, formatCompactCountdown, accountInitials, selectAutoSwitchCandidate }; })();`, context);
  // The real i18n runtime plus the real locale pack: the panel must resolve its wording through
  // the pack instead of falling back to the raw English literal.
  const i18nCode = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');
  vm.runInContext(i18nCode, context);
  vm.runInContext(panelsCode, context);

  const changeCalls = [];
  let detectCalls = 0;
  const opts = {
    enabled: true,
    language: 'zh-CN',
    proxyEnabled: false,
    proxyUrl: '',
    proxyBypass: 'localhost,127.0.0.1,::1',
    proxyForceHttp1: false
  };
  const panels = context.__agyPanels({
    version: '2.18.0',
    t: v => v,
    defaults: opts,
    options: () => opts,
    settingsError: () => '',
    state: () => ({ contextWindow: { maxTokens: 200000 } }),
    accounts: () => null,
    account: () => null,
    accountFetchedAt: () => null,
    dashboard: () => null,
    proxyStatus: () => null,
    detectProxy: async () => {
      detectCalls += 1;
      return {
        ok: true,
        candidates: [{
          url: 'http://127.0.0.1:10808',
          protocol: 'http:',
          host: '127.0.0.1',
          port: 10808,
          source: 'system',
          tunnelOk: true,
          verified: true,
          usable: true,
          recommended: true,
          needsAuth: false,
          latencyMs: 5,
          errorCode: '',
          error: '',
          errorDetail: ''
        }, {
          url: '',
          protocol: '',
          host: '127.0.0.1',
          port: 7890,
          source: 'fixed',
          tunnelOk: false,
          verified: false,
          usable: false,
          recommended: false,
          needsAuth: false,
          latencyMs: null,
          errorCode: 'timeout',
          error: 'Detection timed out',
          errorDetail: ''
        }],
        scannedAt: new Date(0).toISOString(),
        notes: []
      };
    },
    capabilities: () => ({}),
    estimates: () => [],
    subscribe: () => () => {},
    revision: () => 0,
    request: () => Promise.resolve({ status: 'idle' }),
    change: async patch => { changeCalls.push(patch); Object.assign(opts, patch); },
    loadDashboard: async () => null,
    loadAccounts: async () => null,
    loadProxyStatus: async () => null,
    isTurnRunning: () => false
  });

  function renderChild(node) {
    const prevComp = activeComponent;
    const prevIdx = hookIdx;
    activeComponent = `${prevComp}>${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
    hookIdx = 0;
    try { return node.type({ ...node.props, children: node.children }); }
    finally { activeComponent = prevComp; hookIdx = prevIdx; }
  }
  function collectText(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    if (typeof node === 'object') {
      if (typeof node.type === 'function') return collectText(renderChild(node));
      const children = Array.isArray(node.children) ? node.children : [node.children];
      return [collectText(children), collectText(node.props?.label), collectText(node.props?.rightElement), collectText(node.props?.extraContent)].filter(Boolean).join(' ');
    }
    return '';
  }
  function find(node, id) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) { for (const item of node) { const r = find(item, id); if (r) return r; } return null; }
    if (node.props?.['data-testid'] === id) return node;
    if (typeof node.type === 'function') return find(renderChild(node), id);
    for (const value of [...(Array.isArray(node.children) ? node.children : [node.children]), node.props?.label, node.props?.rightElement, node.props?.extraContent]) {
      const r = find(value, id);
      if (r) return r;
    }
    return null;
  }

  const renderSettings = () => { activeComponent = 'settings'; hookIdx = 0; return panels.Settings(); };
  let tree = renderSettings();
  find(tree, 'agy-settings-cat-accounts').props.onClick();
  tree = renderSettings();

  // The detect button lives inside the "Application proxy (no TUN)" block, so it must stay
  // hidden while the proxy is disabled and appear once the user turns it on.
  assert.equal(find(tree, 'agy-proxy-detect-btn'), null, 'the detect button must be hidden while the proxy is disabled');

  opts.proxyEnabled = true;
  tree = renderSettings();
  const detectBtn = find(tree, 'agy-proxy-detect-btn');
  assert.ok(detectBtn, 'the detect button must be visible once the proxy is enabled');

  detectBtn.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  tree = renderSettings();
  assert.equal(detectCalls, 1);
  assert.deepEqual(changeCalls, [], 'auto detect must never persist settings');
  const candidate = find(tree, 'agy-proxy-candidate-0');
  assert.ok(candidate, 'expected a detected candidate button');
  assert.ok(collectText(candidate).includes('http://127.0.0.1:10808'));
  // The status is a literal, translated phrase; the backend only supplies the error code.
  const verifiedStatus = find(tree, 'agy-proxy-candidate-status-0');
  assert.ok(verifiedStatus, 'expected a status for the detected candidate');
  assert.ok(collectText(verifiedStatus).includes('已验证可用'));
  const failedStatus = find(tree, 'agy-proxy-candidate-status-1');
  assert.ok(failedStatus, 'expected a status for the failed candidate');
  assert.ok(collectText(failedStatus).includes('检测超时'));

  // In an English UI the status must come from the English literal, never from the backend.
  opts.language = 'en';
  tree = renderSettings();
  const englishStatus = find(tree, 'agy-proxy-candidate-status-1');
  assert.ok(collectText(englishStatus).includes('Detection timed out'));
  assert.equal(/[\u4e00-\u9fff]/u.test(collectText(englishStatus)), false, 'an English UI must not leak Chinese');
  opts.language = 'zh-CN';
  tree = renderSettings();

  // Every status phrase must resolve through the real locale pack in every shipped language.
  // Simplified-only wording would mean the backend or a template string bypassed the pack.
  const SIMPLIFIED_ONLY = /(检测|超时|验证|失败|代理|不可用|未通过|需要账号密码)/u;
  for (const language of ['en', ...SUPPORTED_LANGUAGES.filter(item => getLocalePack(item))]) {
    context.__agyLocalePack = getLocalePack(language);
    opts.language = language;
    tree = renderSettings();
    const pack = getLocalePack(language);
    const success = collectText(find(tree, 'agy-proxy-candidate-status-0'));
    const failure = collectText(find(tree, 'agy-proxy-candidate-status-1'));
    const expectedSuccess = language === 'en' ? 'verified' : (pack.uiEntries['verified'] ?? pack.entries['verified']);
    const expectedFailure = language === 'en'
      ? 'Detection timed out'
      : (pack.uiEntries['Detection timed out'] ?? pack.entries['Detection timed out']);
    assert.ok(expectedSuccess, `${language}: the locale pack must carry the verified status`);
    assert.ok(expectedFailure, `${language}: the locale pack must carry the failure status`);
    assert.equal(success, expectedSuccess, `${language}: the success status must come from the locale pack`);
    assert.equal(failure, expectedFailure, `${language}: the failure status must come from the locale pack`);
    if (language !== 'zh-CN' && language !== 'zh-TW') {
      assert.equal(SIMPLIFIED_ONLY.test(success), false, `${language}: the success status leaked simplified Chinese: ${success}`);
      assert.equal(SIMPLIFIED_ONLY.test(failure), false, `${language}: the failure status leaked simplified Chinese: ${failure}`);
    }
  }
  opts.language = 'zh-CN';
  tree = renderSettings();
  const feedback = find(tree, 'agy-proxy-feedback');
  assert.ok(feedback, 'expected feedback after detection');
  assert.ok(collectText(feedback).includes('http://127.0.0.1:10808'));

  tree = renderSettings();
  const hostInput = find(tree, 'agy-proxy-host-input');
  const portInput = find(tree, 'agy-proxy-port-input');
  const protocolSelect = find(tree, 'agy-proxy-protocol-select');
  assert.equal(hostInput.props.value, '127.0.0.1');
  assert.equal(portInput.props.value, '10808');
  assert.ok(collectText(protocolSelect).includes('HTTP'), 'the protocol select must keep the colon form');
  const httpItem = find(tree, 'agy-proxy-protocol-select-http:');
  assert.ok(httpItem, 'the protocol select must offer the colon form');
  assert.equal(httpItem.props.selected, true, 'the detected protocol draft must be selected in colon form');
  assert.deepEqual(changeCalls, [], 'auto detect must never persist settings');
});
