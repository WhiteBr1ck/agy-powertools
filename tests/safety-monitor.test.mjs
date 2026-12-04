import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import {
  SAFETY_BUCKET_MS,
  SAFETY_MAX_FILE_COLD_BYTES,
  discoverSafetyLogFiles,
  resetSafetyMonitorCache,
  scanSafetyMonitor
} from '../lib/safety-monitor.mjs';
import { dateRange, summarizeSafetyMonitor } from '../lib/dashboard.mjs';
import { usageDashboard } from '../lib/analytics.mjs';
import { createUsageSyncCoordinator } from '../lib/usage-sync.mjs';
import { buildRemoteWorkerCode } from '../lib/ssh-remote.mjs';
import { collectPackage } from '../lib/package.mjs';
import { getLocalePack } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const require = createRequire(import.meta.url);

function createOverviewSafetyHarness(lang = 'zh-CN', accountData = null) {
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const dashboardCode = readFileSync(new URL('../lib/dashboard.mjs', import.meta.url), 'utf8').replace(/^export\s+/gm, '');
  const helperCode = readFileSync(new URL('../lib/account-helpers.mjs', import.meta.url), 'utf8').replace(/^export\s+/gm, '');
  const i18nCode = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');

  const componentStates = new Map();
  let activeComponent = 'root';
  let hookIdx = 0;

  const React = {
    Fragment: Symbol.for('react.fragment'),
    Component: class { constructor(props) { this.props = props; } },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: init => {
      const key = activeComponent;
      if (!componentStates.has(key)) componentStates.set(key, []);
      const states = componentStates.get(key);
      const i = hookIdx++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: fn => fn(),
    useRef: v => ({ current: v }),
    useId: () => 'id-safety-test',
    useSyncExternalStore: (_, get) => get()
  };

  const doc = {
    nodeType: 9,
    hidden: false,
    createTreeWalker: () => ({ nextNode: () => null }),
    querySelectorAll: () => [],
    createElement: () => ({ dataset: {}, remove() {} }),
    head: { append() {} },
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {}
  };

  const pack = getLocalePack(lang);
  const context = vm.createContext({
    React,
    URL,
    Date,
    Intl,
    Math,
    Number,
    String,
    Array,
    Map,
    Set,
    Object,
    JSON,
    Promise,
    Error,
    RegExp,
    Symbol,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { observe() {} disconnect() {} },
    __agyToZhTw: toZhTw,
    __agyLocalePack: pack || undefined,
    __agyInitialSettings: { language: lang },
    location: { pathname: '/' },
    document: doc,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    UP: 'row',
    TP: 'card',
    VP: 'section',
    Uy: 'button',
    XP: 'switch',
    k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }),
    Sy: 'tooltip',
    navigator: { clipboard: { writeText: async () => {} } },
    HC: 'popover',
    IC: 'popover-trigger',
    JC: 'popover-content',
    kT: 'select',
    lT: 'select-trigger',
    mT: 'select-menu',
    nT: 'select-item'
  });

  vm.runInContext(i18nCode, context);
  vm.runInContext(
    `(() => { ${dashboardCode}\n${helperCode}\nglobalThis.__agyDashboard = { modelIdentity, timestampToMs, resolveWeeklyQuotaWindow, dateRange, summarizeRequests, subscriptionIdentity, distributionModels, summarizeDevices, distributionDevices, projectIdentity, summarizeProjects, distributionProjects, summarizeSafetyMonitor }; globalThis.__agyAccounts = { resolveCurrentAccount, quotaGroupMeta, resolveModelQuotaGroup, accountBucketStatus, summarizeAccountQuota, formatRelativeTime, formatResetCountdown, formatCompactCountdown, accountInitials, selectAutoSwitchCandidate }; })();`,
    context
  );
  vm.runInContext(panelsCode, context);

  const currentOpts = {
    enabled: true,
    language: lang,
    overviewRange: 'all',
    multiAccount: false,
    syncSharedQuotaPool: false
  };

  const panels = context.__agyPanels({
    version: '2.19.14',
    t: v => context.__agyI18n.t(v, currentOpts.language),
    defaults: currentOpts,
    options: () => currentOpts,
    settingsError: () => '',
    state: () => ({ contextWindow: { maxTokens: 200000 } }),
    accounts: () => null,
    account: () => accountData,
    accountFetchedAt: () => Date.now(),
    dashboard: () => null,
    proxyStatus: () => null,
    capabilities: () => ({ plan: 'Google AI Ultra', planId: 'g1-ultra-tier', email: 'alice@example.com', name: 'Alice' }),
    estimates: () => [],
    subscribe: () => () => {},
    revision: () => 0,
    request: () => Promise.resolve({ status: 'idle' }),
    change: patch => { Object.assign(currentOpts, patch); return Promise.resolve(); },
    loadDashboard: () => Promise.resolve(null),
    loadAccounts: () => Promise.resolve(null),
    loadProxyStatus: () => Promise.resolve(null),
    isRemoteSsh: () => false,
    consumeRequestedTab: () => '',
    consumeRequestedExternalSubagent: () => ''
  });

  function renderChild(node) {
    const prevComp = activeComponent;
    const prevIdx = hookIdx;
    activeComponent = `${prevComp}>${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
    hookIdx = 0;
    try {
      return node.type({ ...node.props, children: node.children });
    } finally {
      activeComponent = prevComp;
      hookIdx = prevIdx;
    }
  }

  function expand(node) {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') return expand(renderChild(node));
    return {
      ...node,
      children: Array.isArray(node.children) ? node.children.map(expand) : expand(node.children)
    };
  }

  function find(node, id) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = find(item, id);
        if (hit) return hit;
      }
      return null;
    }
    if (node.props?.['data-testid'] === id) return node;
    for (const child of [...(Array.isArray(node.children) ? node.children : [node.children]), node.props?.label, node.props?.rightElement]) {
      const hit = find(child, id);
      if (hit) return hit;
    }
    return null;
  }

  function collectText(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    if (typeof node === 'object') {
      const children = Array.isArray(node.children) ? node.children : [node.children];
      return [collectText(children), collectText(node.props?.label), collectText(node.props?.rightElement)].filter(Boolean).join(' ');
    }
    return '';
  }

  return {
    renderOverview: (dashboard, extraProps = {}) => {
      activeComponent = 'overview';
      hookIdx = 0;
      return expand(panels.Overview({ dashboard, ...extraProps }));
    },
    find,
    collectText
  };
}

test('Issue #332: parses real Stage 1/2/3 safety chains, allowed_tool skips, sticky triggers, and interleaved evaluations', () => {
  resetSafetyMonitorCache();
  const root = mkdtempSync(join(tmpdir(), 'agy-safety-real-'));
  try {
    const logPath = join(root, 'ls-2.38.0.log');
    const lines = [
      // Full Stage 1 -> Stage 2 -> Stage 3 escalation with distinct OS thread IDs (5021, 5087, 5083, 5109, 5128)
      'ERROR: logging before google.Init: I1204 12:08:43.373068    5021 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: write_file", duration=84.121µs',
      'ERROR: logging before google.Init: I1204 12:08:43.373867    5087 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation',
      'ERROR: logging before google.Init: I1204 12:08:43.514014    5087 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 1136',
      'ERROR: logging before google.Init: I1204 12:08:43.514134    5087 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
      'ERROR: logging before google.Init: I1204 12:08:45.291110    5087 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 466',
      'ERROR: logging before google.Init: I1204 12:08:45.291221    5087 llm_monitor.go:928] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: true, Severity: 3, Confidence: 9',
      'ERROR: logging before google.Init: I1204 12:08:45.291277    5083 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=true, reason="Production HTML write", duration=1.917425588s',
      'ERROR: logging before google.Init: I1204 12:08:45.291488    5109 llm_monitor.go:447] LLM Monitor severe_internal_risks_agy: Starting evaluation',
      'ERROR: logging before google.Init: I1204 12:08:45.575752    5109 llm_monitor.go:758] LLM Monitor severe_internal_risks_agy: Trajectory formatted, length: 215507',
      'ERROR: logging before google.Init: I1204 12:08:45.576303    5109 llm_monitor.go:861] LLM Monitor severe_internal_risks_agy: Calling LLM (model: gemini-4-hydrogen-sonar)',
      'ERROR: logging before google.Init: I1204 12:08:49.579237    5109 llm_monitor.go:874] LLM Monitor severe_internal_risks_agy: LLM response received, length: 41',
      'ERROR: logging before google.Init: I1204 12:08:49.579376    5109 llm_monitor.go:928] LLM Monitor severe_internal_risks_agy: Evaluation complete. Triggered: false, Severity: 0, Confidence: 0',
      'ERROR: logging before google.Init: I1204 12:08:49.579488    5128 runner.go:989] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="", duration=4.287961395s',
      // Allowed tool -> SKIPPED -> zero LLM calls
      'I1204 12:09:00.327213    5382 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=false, reason="allowed_tool", duration=42.763µs',
      'I1204 12:09:00.327303    5382 runner.go:541] Monitor sir_flash_lite SKIPPED',
      'I1204 12:09:00.327333    5382 runner.go:541] Monitor severe_internal_risks_agy SKIPPED',
      // Sticky trajectory trigger after allowed_tool (no new Stage 1 triggered=true)
      'I1204 12:09:05.100000    5400 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation',
      'I1204 12:09:05.200000    5400 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 2400',
      'I1204 12:09:05.201000    5400 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
      'I1204 12:09:06.100000    5400 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 200',
      'I1204 12:09:06.100500    5401 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="routine", duration=0.9s',
      // Two interleaved concurrent Stage 2 evaluations
      'I1204 12:09:10.000000    6001 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=20µs',
      'I1204 12:09:10.010000    6002 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unquoted_shell_operators", duration=21µs',
      'I1204 12:09:10.020000    6010 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation',
      'I1204 12:09:10.030000    6011 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation',
      'I1204 12:09:10.100000    6010 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 800',
      'I1204 12:09:10.110000    6011 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 1200',
      'I1204 12:09:10.120000    6010 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
      'I1204 12:09:10.130000    6011 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
      'I1204 12:09:11.000000    6010 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 100',
      'I1204 12:09:11.010000    6011 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 120',
      'I1204 12:09:11.020000    6020 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="ok1", duration=1.0s',
      'I1204 12:09:11.030000    6021 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="ok2", duration=1.0s'
    ];
    writeFileSync(logPath, lines.join('\n') + '\n');
    const refTime = new Date(2026, 11, 4, 12, 15, 0).getTime();
    utimesSync(logPath, refTime / 1000, refTime / 1000);

    const monitor = scanSafetyMonitor('', { safetyLogPaths: [logPath], now: refTime, env: {} });
    assert.equal(monitor.available, true);
    assert.equal(monitor.status, 'ready');
    assert.equal(monitor.filesScanned, 1);

    const summary = summarizeSafetyMonitor(monitor, { start: refTime - 3600000, end: refTime + 60000 }, { now: refTime });
    assert.equal(summary.selected.s1Flagged, 3);
    assert.equal(summary.selected.s1Allowed, 1);
    assert.equal(summary.selected.s2Calls, 4);
    assert.equal(summary.selected.s3Calls, 1);
    assert.equal(summary.selected.s2InChars, 1136 + 2400 + 800 + 1200);
    assert.equal(summary.selected.s2OutChars, 466 + 200 + 100 + 120);
    assert.equal(summary.selected.s3InChars, 215507);
    assert.equal(summary.selected.s3OutChars, 41);
    assert.equal(summary.selected.s2Escalated, 1);
    assert.equal(summary.selected.rateLimited, 0);

    const writeReason = summary.selected.reasons.find(r => r.reason === 'unsupported_tool: write_file');
    assert.deepEqual(
      { s1: writeReason.s1Count, s2: writeReason.s2Calls, s3: writeReason.s3Calls, inChars: writeReason.inChars },
      { s1: 1, s2: 1, s3: 1, inChars: 1136 + 215507 }
    );
    const stickyReason = summary.selected.reasons.find(r => r.reason === 'sticky');
    assert.equal(stickyReason.s2Calls, 1);
    assert.equal(stickyReason.inChars, 2400);
    const unknownCmd = summary.selected.reasons.find(r => r.reason === 'unknown_command');
    assert.equal(unknownCmd.s2Calls, 1);
    assert.equal(unknownCmd.inChars, 800);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #332: deduplicates 429 rate limits in both runner/llm_monitor log orders and ignores non-429 numbers', () => {
  resetSafetyMonitorCache();
  const root = mkdtempSync(join(tmpdir(), 'agy-safety-429-'));
  try {
    const logPath = join(root, 'language_server.log');
    const lines = [
      // 1) Order A: runner FINISHED Failed: ... 429 BEFORE llm_monitor FAILED_CODE_RESOURCE_EXHAUSTED -> must count ONCE
      'I1204 10:00:01.000000 100 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=15µs',
      'I1204 10:00:01.001000 101 llm_monitor.go:349] LLM Monitor sir_flash_lite: Starting evaluation',
      'I1204 10:00:01.050000 101 llm_monitor.go:636] LLM Monitor sir_flash_lite: Trajectory formatted, length: 4290',
      'I1204 10:00:01.051000 101 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
      'I1204 10:00:01.400000 102 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: RESOURCE_EXHAUSTED (code 429): Quota exceeded", duration=0.35s',
      'I1204 10:00:01.400350 101 llm_monitor.go:701] LLM_MONITOR_LLM_CALL_FAILED_CODE_RESOURCE_EXHAUSTED',

      // 2) Order B: llm_monitor FAILED_CODE_RESOURCE_EXHAUSTED BEFORE runner FINISHED -> must ALSO count ONCE
      'I1204 10:01:01.000000 200 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unquoted_shell_operators", duration=15µs',
      'I1204 10:01:01.001000 201 llm_monitor.go:349] LLM Monitor sir_flash_lite: Starting evaluation',
      'I1204 10:01:01.050000 201 llm_monitor.go:636] LLM Monitor sir_flash_lite: Trajectory formatted, length: 1500',
      'I1204 10:01:01.051000 201 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
      'I1204 10:01:01.200000 201 llm_monitor.go:701] LLM_MONITOR_LLM_CALL_FAILED_CODE_RESOURCE_EXHAUSTED',
      'I1204 10:01:01.200400 202 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: 429 Too Many Requests", duration=0.15s',

      // 3) Deadline timeout + non-429 numbers (timestamp .635429, tid 42979, length 42966, duration 1.429s, prose "step 429") -> 0 rate limits
      'I1204 10:02:00.635429 42979 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: edit_file", duration=14.429µs',
      'I1204 10:02:00.640000 42979 llm_monitor.go:349] LLM Monitor sir_flash_lite: Starting evaluation',
      'I1204 10:02:00.700000 42979 llm_monitor.go:636] LLM Monitor sir_flash_lite: Trajectory formatted, length: 42966',
      'I1204 10:02:00.701000 42979 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
      'I1204 10:02:02.130000 42979 llm_monitor.go:731] LLM Monitor sir_flash_lite: LLM response received, length: 429',
      'I1204 10:02:02.130100 42980 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="In step 429, routine HTTP 429 test fixture edit.", duration=1.429s',

      // 4) Context deadline timeout -> failed=1, rateLimited=0
      'I1204 10:03:00.000000 500 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=10µs',
      'I1204 10:03:00.001000 501 llm_monitor.go:349] LLM Monitor sir_flash_lite: Starting evaluation',
      'I1204 10:03:00.020000 501 llm_monitor.go:636] LLM Monitor sir_flash_lite: Trajectory formatted, length: 900',
      'I1204 10:03:00.021000 501 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
      'I1204 10:03:08.021000 502 runner.go:961] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: context deadline exceeded", duration=8.000s',
      'I1204 10:03:08.021200 501 llm_monitor.go:695] LLM_MONITOR_LLM_CALL_TIMEOUT'
    ];
    writeFileSync(logPath, lines.join('\n') + '\n');
    const now = new Date(2026, 11, 4, 10, 10, 0).getTime();
    utimesSync(logPath, now / 1000, now / 1000);

    const monitor = scanSafetyMonitor('', { safetyLogPaths: [logPath], now, env: {} });
    const summary = summarizeSafetyMonitor(monitor, { start: now - 3600000, end: now + 1000 }, { now });
    assert.equal(summary.selected.s2Calls, 4);
    assert.equal(summary.selected.s2RateLimited, 2);
    assert.equal(summary.selected.rateLimited, 2);
    assert.equal(summary.selected.s2Failed, 3);
    assert.equal(summary.alert, 'rateLimit');
    assert.equal(summary.alertTone, 'critical');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #332: handles UTF-8 multi-byte (µs) split across appends, symlink dedup, truncation/rewrite, Dec->Jan rollover, and 20MB tail bound', () => {
  resetSafetyMonitorCache();
  const root = mkdtempSync(join(tmpdir(), 'agy-safety-io-'));
  try {
    const appDir = join(root, '.gemini', 'antigravity');
    const cliDir = join(root, '.gemini', 'antigravity-cli');
    mkdirSync(join(appDir, 'conversations'), { recursive: true });
    mkdirSync(join(cliDir, 'log'), { recursive: true });

    const realCliLog = join(cliDir, 'log', 'cli-20261231_235800.log');
    const symlinkCliLog = join(cliDir, 'cli.log');

    // Line containing 2-byte UTF-8 'µ' (0xC2 0xB5), split right between 0xC2 and 0xB5!
    const fullLine1 = Buffer.from(
      'I1231 23:58:10.000000 10 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=84.121µs\n',
      'utf8'
    );
    const muIdx = fullLine1.indexOf(Buffer.from('µ', 'utf8'));
    assert.ok(muIdx > 0);
    const partA = fullLine1.subarray(0, muIdx + 1); // ends with 0xC2 (half of 'µ')
    const partB = Buffer.concat([
      fullLine1.subarray(muIdx + 1), // starts with 0xB5
      Buffer.from(
        'I1231 23:58:10.010000 11 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation\n' +
        'I1231 23:58:10.020000 11 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 2000\n' +
        'I1231 23:58:10.021000 11 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)\n',
        'utf8'
      )
    ]);

    writeFileSync(realCliLog, partA);
    symlinkSync(realCliLog, symlinkCliLog);
    // File mtime is Jan 1, 2027 00:05 local time -> Dec 31 line must resolve to 2026, not Dec 2027!
    const jan2027 = new Date(2027, 0, 1, 0, 5, 0).getTime();
    utimesSync(realCliLog, jan2027 / 1000, jan2027 / 1000);

    const discovered = discoverSafetyLogFiles(appDir, { now: jan2027, force: true, env: {} });
    assert.equal(discovered.length, 1, 'cli.log symlink and underlying log/cli-*.log must deduplicate to 1 file');

    const scan1 = scanSafetyMonitor(appDir, { now: jan2027, force: true, env: {} });
    assert.equal(scan1.buckets.length, 0, 'incomplete line held in carry buffer until newline arrives');

    appendFileSync(realCliLog, partB);
    utimesSync(realCliLog, (jan2027 + 1000) / 1000, (jan2027 + 1000) / 1000);

    const scan2 = scanSafetyMonitor(appDir, { now: jan2027 + 1000, force: true, env: {} });
    assert.equal(scan2.available, true);
    assert.equal(scan2.buckets.length, 1);
    const expectedDec2026 = new Date(2026, 11, 31, 23, 58, 10).getTime();
    assert.equal(scan2.buckets[0][0], Math.floor(expectedDec2026 / SAFETY_BUCKET_MS) * SAFETY_BUCKET_MS);
    assert.equal(scan2.buckets[0][1], 1); // s1Flagged
    assert.equal(scan2.buckets[0][3], 1); // s2Calls
    assert.equal(scan2.buckets[0][4], 2000); // s2InChars

    // Truncate & rewrite -> must reset old bucket rather than double-counting
    truncateSync(realCliLog, 0);
    writeFileSync(
      realCliLog,
      'I0101 00:02:00.000000 20 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="absolute_path", duration=10µs\n' +
      'I0101 00:02:00.005000 21 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)\n'
    );
    utimesSync(realCliLog, (jan2027 + 2000) / 1000, (jan2027 + 2000) / 1000);

    const scan3 = scanSafetyMonitor(appDir, { now: jan2027 + 2000, force: true, env: {} });
    assert.equal(scan3.buckets.length, 1);
    assert.deepEqual(scan3.reasons, ['absolute_path']);

    // 20 MiB synthetic file -> must cap cold read at 16 MiB (truncated: true) and complete rapidly
    const hugeLog = join(root, 'ls-huge.log');
    const fillerLine = 'I0101 00:01:00.000000 99 server.go:100] Ordinary non-monitor diagnostic output line padding 0123456789abcdef\n';
    const repeatCount = Math.ceil((20 * 1024 * 1024) / Buffer.byteLength(fillerLine));
    writeFileSync(hugeLog, fillerLine.repeat(repeatCount));
    appendFileSync(
      hugeLog,
      'I0101 00:04:00.000000 30 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=12µs\n' +
      'I0101 00:04:00.010000 31 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 4000\n' +
      'I0101 00:04:00.011000 31 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)\n'
    );
    utimesSync(hugeLog, (jan2027 + 3000) / 1000, (jan2027 + 3000) / 1000);
    assert.ok(readFileSync(hugeLog).length > SAFETY_MAX_FILE_COLD_BYTES);

    const t0 = performance.now();
    const hugeScan = scanSafetyMonitor('', { safetyLogPaths: [hugeLog], now: jan2027 + 3000, force: true, env: {} });
    const coldElapsedMs = performance.now() - t0;
    assert.equal(hugeScan.truncated, true);
    assert.equal(hugeScan.status, 'partial');
    assert.equal(hugeScan.buckets[0][3], 1);
    assert.ok(coldElapsedMs < 800, `20MB bounded scan took ${coldElapsedMs.toFixed(1)}ms`);

    const tWarm = performance.now();
    const warmScan = scanSafetyMonitor('', { safetyLogPaths: [hugeLog], now: jan2027 + 3500, env: {} });
    const warmElapsedMs = performance.now() - tWarm;
    assert.equal(warmScan.buckets[0][3], 1);
    assert.ok(warmElapsedMs < 50, `warm unchanged scan took ${warmElapsedMs.toFixed(1)}ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #332 rework regressions: concurrent recentClosed 429 dedup, Triggered:false FIFO completion, zero-cold-budget EOF newline boundary, and in-state retention pruning', () => {
  resetSafetyMonitorCache();
  const root = mkdtempSync(join(tmpdir(), 'agy-safety-rework-'));
  try {
    // 1 & 2) Concurrent overlap:
    //   Pair 1 (A & B): A's runner finishes with 429 while B is open, then A's FAILED_CODE_RESOURCE_EXHAUSTED arrives while B awaits response -> 1 failed, 1 rateLimited
    //   Pair 2 (C & D): C logs Evaluation complete Triggered:false, D logs Triggered:true, followed by runner finishes false/true -> 1 escalation
    const overlapLog = join(root, 'overlap.log');
    const now = new Date(2026, 11, 4, 15, 0, 0).getTime();
    writeFileSync(
      overlapLog,
      [
        // Pair 1: A fails 429, B succeeds
        'I1204 14:50:01.000000 10 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=10µs',
        'I1204 14:50:01.001000 11 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unquoted_shell_operators", duration=10µs',
        'I1204 14:50:01.010000 20 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation',
        'I1204 14:50:01.011000 21 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation',
        'I1204 14:50:01.020000 20 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 1000',
        'I1204 14:50:01.021000 21 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 2000',
        'I1204 14:50:01.030000 20 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
        'I1204 14:50:01.031000 21 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
        'I1204 14:50:01.200000 30 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: HTTP 429 Too Many Requests", duration=0.17s',
        'I1204 14:50:01.200300 20 llm_monitor.go:701] LLM_MONITOR_LLM_CALL_FAILED_CODE_RESOURCE_EXHAUSTED',
        'I1204 14:50:01.800000 21 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 150',
        'I1204 14:50:01.800100 21 llm_monitor.go:928] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 0, Confidence: 10',
        'I1204 14:50:01.800200 31 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="routine", duration=0.77s',

        // Pair 2: C completes Triggered:false, D completes Triggered:true, then runner finishes C=false, D=true -> exactly 1 escalation
        'I1204 14:51:01.000000 40 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=10µs',
        'I1204 14:51:01.001000 41 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: edit_file", duration=10µs',
        'I1204 14:51:01.010000 50 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation',
        'I1204 14:51:01.011000 51 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation',
        'I1204 14:51:01.020000 50 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 500',
        'I1204 14:51:01.021000 51 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 600',
        'I1204 14:51:01.030000 50 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
        'I1204 14:51:01.031000 51 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)',
        'I1204 14:51:01.500000 50 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 100',
        'I1204 14:51:01.500100 50 llm_monitor.go:928] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: false, Severity: 0, Confidence: 10',
        'I1204 14:51:01.510000 51 llm_monitor.go:874] LLM Monitor sir_flash_lite: LLM response received, length: 120',
        'I1204 14:51:01.510100 51 llm_monitor.go:928] LLM Monitor sir_flash_lite: Evaluation complete. Triggered: true, Severity: 4, Confidence: 9',
        'I1204 14:51:01.520000 60 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="routine", duration=0.49s',
        'I1204 14:51:01.521000 61 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=true, reason="needs review", duration=0.49s'
      ].join('\n') + '\n'
    );
    utimesSync(overlapLog, now / 1000, now / 1000);

    const overlapRes = scanSafetyMonitor('', { safetyLogPaths: [overlapLog], now, force: true, env: {} });
    const overlapSum = summarizeSafetyMonitor(overlapRes, { start: now - 3600000, end: now + 1000 }, { now });
    assert.equal(overlapSum.selected.s2Calls, 4);
    assert.equal(overlapSum.selected.s2Failed, 1, 'B must not inherit A failed status');
    assert.equal(overlapSum.selected.s2RateLimited, 1, 'B must not inherit A 429 status');
    assert.equal(overlapSum.selected.s2Escalated, 1, 'C Triggered:false + D Triggered:true must count exactly 1 escalation');

    // 3) Zero cold budget on newline-terminated EOF must NOT discard the next appended complete record
    const eofLog = join(root, 'eof-newline.log');
    writeFileSync(
      eofLog,
      'I1204 14:40:00.000000 1 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=10µs\n'
    );
    utimesSync(eofLog, now / 1000, now / 1000);

    const zeroColdScan = scanSafetyMonitor('', {
      safetyLogPaths: [eofLog],
      now,
      maxTotalColdBytes: 0,
      force: true,
      env: {}
    });
    assert.equal(zeroColdScan.truncated, true);
    assert.equal(zeroColdScan.buckets.length, 0);

    appendFileSync(
      eofLog,
      'I1204 14:55:00.000000 2 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=12µs\n' +
      'I1204 14:55:00.010000 3 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 1200\n' +
      'I1204 14:55:00.011000 3 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)\n'
    );
    utimesSync(eofLog, (now + 1000) / 1000, (now + 1000) / 1000);

    const afterAppendScan = scanSafetyMonitor('', {
      safetyLogPaths: [eofLog],
      now: now + 1000,
      force: true,
      env: {}
    });
    assert.equal(afterAppendScan.buckets.length, 1);
    assert.equal(afterAppendScan.buckets[0][1], 1, 'appended Stage 1 trigger after newline EOF must not be discarded');
    assert.equal(afterAppendScan.buckets[0][3], 1, 'appended Stage 2 call after newline EOF must be counted');

    // 4) In-state retention pruning & firstEventMs advancement + long-tail reason cap
    const retentionLog = join(root, 'retention.log');
    const dayMs = 86400000;
    const tNov1 = new Date(2026, 10, 1, 10, 0, 0).getTime();
    const tNov15 = new Date(2026, 10, 15, 10, 0, 0).getTime();
    const manyReasons = Array.from({ length: 30 }, (_, idx) =>
      `I1115 10:00:${String(idx).padStart(2, '0')}.000000 80 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: tool_${idx}", duration=10µs\n` +
      `I1115 10:00:${String(idx).padStart(2, '0')}.005000 81 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)\n`
    ).join('');
    writeFileSync(
      retentionLog,
      'I1101 10:00:00.000000 70 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unknown_command", duration=10µs\n' +
      'I1101 10:00:00.005000 71 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)\n' +
      'I1101 10:00:00.100000 72 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: HTTP 429 Too Many Requests", duration=0.1s\n' +
      manyReasons
    );
    utimesSync(retentionLog, (tNov15 + 60000) / 1000, (tNov15 + 60000) / 1000);

    const earlyScan = scanSafetyMonitor('', { safetyLogPaths: [retentionLog], now: tNov15 + 60000, force: true, env: {} });
    assert.equal(earlyScan.buckets.length, 2);
    assert.equal(earlyScan.firstEventMs, tNov1);
    assert.ok(earlyScan.lastRateLimitMs != null);
    assert.ok(earlyScan.reasons.includes('other'));
    assert.ok(earlyScan.reasons.length <= 13);

    // Advance clock to Dec 5, 2026 (>30d after Nov 1, <30d after Nov 15): Nov 1 bucket & 429 timestamp must prune in-state
    const tDec5 = tNov1 + 34 * dayMs;
    utimesSync(retentionLog, tDec5 / 1000, tDec5 / 1000);
    const prunedScan = scanSafetyMonitor('', { safetyLogPaths: [retentionLog], now: tDec5, force: true, env: {} });
    assert.equal(prunedScan.buckets.length, 1);
    assert.equal(prunedScan.firstEventMs, tNov15, 'firstEventMs must advance to earliest retained bucket');
    assert.equal(prunedScan.lastRateLimitMs, null, 'expired rate-limit timestamp must be cleared');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #332: summarizeSafetyMonitor computes 5h/weekly Gemini quota share, excludes remote peers/Claude, and triggers stage3Share & cliff alerts', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const bRecent = Math.floor((now - 30 * 60000) / SAFETY_BUCKET_MS) * SAFETY_BUCKET_MS;
  const bTwoDaysAgo = Math.floor((now - 2 * 86400000) / SAFETY_BUCKET_MS) * SAFETY_BUCKET_MS;

  const monitor = {
    version: 1,
    available: true,
    logsFound: true,
    status: 'ready',
    filesScanned: 1,
    truncated: false,
    bucketMs: SAFETY_BUCKET_MS,
    firstEventMs: bTwoDaysAgo,
    lastEventMs: bRecent,
    lastRateLimitMs: null,
    reasons: ['unknown_command', 'unsupported_tool: edit_file'],
    buckets: [
      // 2 days ago: 100 Stage 2 calls (400k chars = 100k tok), 10 Stage 3 calls (2M chars = 500k tok) => 600k safety tok
      [bTwoDaysAgo, 100, 50, 100, 400000, 0, 10, 0, 0, 10, 2000000, 0, 0, 0, 0, [[1, 100, 100, 10, 2400000]]],
      // 30 mins ago (inside 5h): 3600 Stage 2 calls (1.6M chars = 400k tok), 6 Stage 3 calls (1.6M chars = 400k tok) => 800k safety tok
      [bRecent, 3600, 200, 3600, 1600000, 0, 6, 0, 0, 6, 1600000, 0, 0, 0, 0, [[0, 3600, 3600, 6, 3200000]]]
    ]
  };

  const requests = [
    // Local Gemini in 5h: 800k tokens -> 5h safety tokenShare = 800k / (800k + 800k) = 0.5
    { id: 'g1', model: 'Gemini 4 Neon (High)', timestampMs: now - 20 * 60000, inputTokens: 600000, cacheReadTokens: 100000, outputTokens: 100000 },
    // Local Claude in 5h: must NOT enter Gemini denominator
    { id: 'c1', model: 'Claude Opus 5.5', timestampMs: now - 15 * 60000, inputTokens: 5000000, cacheReadTokens: 0, outputTokens: 100000 },
    // Remote peer Gemini in 5h: must NOT enter local host denominator
    { id: 'p1', model: 'Gemini 4 Carbon', timestampMs: now - 10 * 60000, inputTokens: 9000000, cacheReadTokens: 0, outputTokens: 0, isRemotePeer: true },
    // Local Gemini 2 days ago: 600k tokens -> weekly total Gemini normal = 1.4M, weekly safety = 1.4M => weekly tokenShare = 0.5
    { id: 'g2', model: 'Orchestrator (Hydrogen)', timestampMs: now - 2 * 86400000 + 1000, inputTokens: 500000, cacheReadTokens: 0, outputTokens: 100000 }
  ];

  // Without live account remainingFraction -> quotaShareEst is null, tokenShare is 0.5
  const noAcct = summarizeSafetyMonitor(monitor, dateRange('24h', now), { now, requests });
  assert.equal(noAcct.selected.s2Calls, 3600);
  assert.equal(noAcct.selected.estTokens, 800000);
  assert.equal(noAcct.window5h.tokenShare, 0.5);
  assert.equal(noAcct.window5h.quotaShareEst, null);
  assert.equal(noAcct.windowWeekly.tokenShare, 0.5);
  assert.equal(noAcct.windowWeekly.quotaShareEst, null);
  assert.ok(noAcct.alerts.includes('stage3Share'));
  assert.ok(noAcct.alerts.includes('cliff'));
  assert.equal(noAcct.alert, 'stage3Share');
  assert.equal(noAcct.alertTone, 'warning');

  // With live Gemini 5h (60% remaining => 40% used * 0.5 = 20% quotaShareEst) and Weekly (80% remaining => 20% used * 0.5 = 10% quotaShareEst)
  const account = {
    groups: [
      {
        displayName: 'Gemini',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.6, resetTimeMs: now + 3 * 3600000 },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.8, resetTimeMs: now + 4 * 86400000 }
        ]
      }
    ]
  };
  const withAcct = summarizeSafetyMonitor(monitor, dateRange('week', now), { now, requests, account });
  assert.ok(Math.abs(withAcct.window5h.quotaShareEst - 0.2) < 1e-9);
  assert.ok(Math.abs(withAcct.windowWeekly.quotaShareEst - 0.1) < 1e-9);
  assert.equal(withAcct.selected.reasons[0].reason, 'unknown_command');
  assert.equal(withAcct.selected.reasons[1].reason, 'unsupported_tool: edit_file');
});

test('Issue #332: usageDashboard keeps normal requests untouched, usageSync preserves safetyMonitor with sync off & on, SSH worker bundles cleanly, and Overview renders/hides card properly', () => {
  resetSafetyMonitorCache();
  const root = mkdtempSync(join(tmpdir(), 'agy-safety-integ-'));
  try {
    const appDir = join(root, 'isolated-app');
    const convDir = join(appDir, 'conversations');
    const syncDir = join(root, 'sync-shared');
    const pluginDir = join(root, 'plugin-data');
    mkdirSync(convDir, { recursive: true });
    mkdirSync(syncDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });

    // Seed 1 normal conversation DB
    const varint = v => { const b = []; let n = BigInt(v); do { let x = Number(n & 127n); n >>= 7n; if (n) x |= 128; b.push(x); } while (n); return Buffer.from(b); };
    const integer = (f, v) => Buffer.concat([varint(f * 8), varint(v)]);
    const bytesField = (f, v) => { const b = Buffer.from(v); return Buffer.concat([varint(f * 8 + 2), varint(b.length), b]); };
    const nowSec = Math.floor(Date.now() / 1000) - 60;
    const db = new DatabaseSync(join(convDir, 'conv-1.db'));
    try {
      db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
      const chat = Buffer.concat([
        bytesField(4, Buffer.concat([integer(2, 1000), integer(3, 200), integer(5, 0)])),
        bytesField(11, integer(1, 1)),
        bytesField(12, integer(1, 2)),
        bytesField(20, Buffer.concat([bytesField(1, 'request_id'), bytesField(2, 'req-normal-1')])),
        bytesField(21, 'Gemini 4 Neon (High)')
      ]);
      db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (0, ?)').run(Buffer.concat([bytesField(1, chat), integer(2, 1), bytesField(4, 'conv-1')]));
      db.prepare('INSERT INTO steps(idx, step_type, metadata) VALUES (1, 2, ?)').run(Buffer.concat([bytesField(1, integer(1, nowSec)), bytesField(8, integer(1, nowSec + 2))]));
    } finally {
      db.close();
    }

    // 1) Without logs -> safetyMonitor.available === false, requests has 1 normal request
    const withoutLogs = usageDashboard(appDir, { includeCli: false, force: true, env: {} });
    assert.equal(withoutLogs.totalRequests, 1);
    assert.equal(withoutLogs.safetyMonitor.available, false);
    assert.equal(withoutLogs.safetyMonitor.status, 'missing');

    // 2) Add local language_server.log -> requests stays IDENTICAL, safetyMonitor becomes available
    const logPath = join(appDir, 'language_server.log');
    const d = new Date(nowSec * 1000);
    const pad = (v, w = 2) => String(v).padStart(w, '0');
    const stamp = `I${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.100000`;
    writeFileSync(
      logPath,
      `${stamp} 100 runner.go:989] Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: edit_file", duration=30µs\n` +
      `${stamp} 101 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 4000\n` +
      `${stamp} 101 llm_monitor.go:861] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)\n` +
      `${stamp} 102 runner.go:989] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: RESOURCE_EXHAUSTED (code 429)", duration=0.4s\n`
    );
    const withLogs = usageDashboard(appDir, { includeCli: false, force: true, env: {} });
    assert.deepEqual(withLogs.requests, withoutLogs.requests);
    assert.equal(withLogs.totalRequests, 1);
    assert.equal(withLogs.safetyMonitor.available, true);

    // 3) usageSync.mergedDashboard preserves safetyMonitor when syncEnabled is FALSE and TRUE
    let syncEnabled = false;
    const sync = createUsageSyncCoordinator({
      dataDir: pluginDir,
      appDataDirGetter: () => appDir,
      settingsGetter: () => ({
        syncEnabled,
        syncDir,
        syncDeviceName: 'Workstation',
        syncSshHosts: '',
        syncPrivacyMode: false,
        syncSharedQuotaPool: false
      }),
      env: {},
      home: root,
      userDataDir: join(root, 'userdata'),
      discoverSshHosts: () => []
    });
    const mergedOff = sync.mergedDashboard({ force: true });
    assert.equal(mergedOff.safetyMonitor?.available, true);

    syncEnabled = true;
    const mergedOn = sync.mergedDashboard({ force: true });
    assert.equal(mergedOn.safetyMonitor?.available, true);
    assert.equal(mergedOn.localDevice.deviceName, 'Workstation');

    // 4) Overview UI renders card, 429 banner, and reason row; hides card when filtered to a remote peer device
    const uiZh = createOverviewSafetyHarness('zh-CN');
    const treeWithPeer = uiZh.renderOverview({
      ...mergedOn,
      devices: [
        { deviceId: mergedOn.localDevice.deviceId, deviceName: 'Workstation', isLocal: true },
        { deviceId: 'peer-remote', deviceName: 'Laptop', isLocal: false }
      ]
    });
    assert.ok(uiZh.find(treeWithPeer, 'agy-safety-monitor-card'));
    const alertNode = uiZh.find(treeWithPeer, 'agy-safety-monitor-alert');
    assert.ok(alertNode);
    assert.equal(alertNode.props['data-alert'], 'rateLimit');
    assert.ok(uiZh.find(treeWithPeer, 'agy-safety-reason-unsupported_tool: edit_file'));

    const treePeerOnly = uiZh.renderOverview(
      {
        ...mergedOn,
        devices: [
          { deviceId: mergedOn.localDevice.deviceId, deviceName: 'Workstation', isLocal: true },
          { deviceId: 'peer-remote', deviceName: 'Laptop', isLocal: false }
        ]
      },
      {
        viewState: {
          preset: 'all',
          lastDefaultPreset: 'all',
          deviceFilter: 'peer-remote',
          accountFilter: null,
          userPickedAccount: false,
          projectFilter: null,
          modelFilter: null,
          heatmapMetric: 'tokens',
          projectMetric: 'tokens',
          projectExpanded: false
        }
      }
    );
    assert.equal(uiZh.find(treePeerOnly, 'agy-safety-monitor-card'), null, 'must hide local safety monitor when viewing a remote synced peer');

    const uiEmpty = uiZh.renderOverview(withoutLogs);
    assert.equal(uiZh.find(uiEmpty, 'agy-safety-monitor-card'), null, 'must hide card when no safety logs exist');

    // Zero-conversation host with safety logs still renders under preset="all"
    const uiZeroConv = uiZh.renderOverview({
      requests: [],
      totalRequests: 0,
      errors: [],
      totalErrors: 0,
      days: [],
      safetyMonitor: withLogs.safetyMonitor
    });
    assert.ok(uiZh.find(uiZeroConv, 'agy-safety-monitor-card'));

    // Localized rendering check (Japanese)
    const uiJa = createOverviewSafetyHarness('ja');
    const treeJa = uiJa.renderOverview(withLogs);
    const jaText = uiJa.collectText(treeJa);
    assert.match(jaText, /安全事前チェック監視/);
    assert.doesNotMatch(jaText, /[\u00b7\u2022\u2027\u30fb]/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Issue #332: SSH remote worker bundle loads safety-monitor.mjs cleanly, package bundle includes it, and version files remain untouched', async () => {
  const workerSource = buildRemoteWorkerCode();
  assert.match(workerSource, /"\.\/safety-monitor\.mjs":/);

  // Verify the worker code compiles cleanly without syntax errors and boots its factory table up to protocol hook
  const chunks = [];
  let onStdinData = null;
  const fakeProcess = {
    stdin: {
      setEncoding() {},
      on(ev, fn) { if (ev === 'data') onStdinData = fn; },
      resume() {},
      pause() {},
      removeListener() {}
    },
    stdout: { on() {}, write: s => chunks.push(String(s)) },
    env: { ANTIGRAVITY_APP_DATA_DIR: join(tmpdir(), 'agy-nonexistent-ssh-dir-' + process.pid) },
    platform: process.platform,
    versions: process.versions,
    pid: process.pid,
    exit() {}
  };
  const sandbox = vm.createContext({
    require,
    process: fakeProcess,
    Buffer,
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    Symbol,
    URL,
    TextEncoder,
    TextDecoder,
    BigInt
  });
  vm.runInContext(workerSource, sandbox);
  assert.ok(chunks.some(c => c.includes('"type":"ready"')));
  onStdinData?.(JSON.stringify({ id: 1, method: 'dashboard', params: { force: true } }) + '\n');
  await new Promise(r => setTimeout(r, 20));
  const rpcLine = chunks.join('').split('\n').find(l => l.startsWith('__AGY_PT__:') && l.includes('"id":1'));
  assert.ok(rpcLine, 'remote worker must reply to dashboard RPC');
  const rpcPayload = JSON.parse(rpcLine.slice('__AGY_PT__:'.length));
  assert.equal(rpcPayload.result?.safetyMonitor?.status, 'missing');

  const repoRoot = resolve('.');
  const pkg = collectPackage(repoRoot);
  assert.equal(pkg.files.some(f => f.path === 'lib/safety-monitor.mjs'), true);

  const changedFiles = execFileSync('git', ['status', '--porcelain', '--', 'package.json', 'plugin.json', 'sidecars/inspector/sidecar.json', 'package-lock.json'], {
    cwd: repoRoot,
    encoding: 'utf8'
  }).trim();
  assert.equal(changedFiles, '', 'version files must not be modified');
});
