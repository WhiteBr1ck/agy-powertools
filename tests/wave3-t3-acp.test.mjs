import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import {
  createSettingsStore,
  DEFAULT_SETTINGS,
  exportSettingsPayload,
  sanitizeImportedSettings
} from '../lib/settings.mjs';
import {
  flushPendingAnalyticsWrites,
  resolveUsageDataDirs,
  usageDashboard
} from '../lib/analytics.mjs';
import { readDatabase } from '../lib/database.mjs';
import { summarizeRequests } from '../lib/dashboard.mjs';
import { buildPeerSnapshot, preparePeerRequests } from '../lib/usage-sync.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

function varint(n) {
  let v = BigInt(n);
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function intField(num, val) {
  return Buffer.concat([varint((num << 3) | 0), varint(val)]);
}

function bytesField(num, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf]);
}

function writeSyntheticConversationDb(rootDir, conversationId, { requestId = 'req-1', model = 'Gemini 4 Carbon (High)', inTok = 120, cacheTok = 0, outTok = 30, sec = Math.floor(Date.now() / 1000) - 60 } = {}) {
  const convDir = join(rootDir, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, `${conversationId}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
    const chat = Buffer.concat([
      bytesField(4, Buffer.concat([intField(2, inTok), intField(3, outTok), intField(5, cacheTok)])),
      bytesField(11, intField(1, 1)),
      bytesField(12, intField(1, 2)),
      bytesField(20, Buffer.concat([bytesField(1, 'request_id'), bytesField(2, requestId)])),
      bytesField(21, model)
    ]);
    const gen = Buffer.concat([bytesField(1, chat), intField(2, 1), bytesField(4, conversationId)]);
    db.prepare('INSERT OR REPLACE INTO gen_metadata(idx, data) VALUES (0, ?)').run(gen);
    const stepMeta = Buffer.concat([bytesField(1, intField(1, sec)), bytesField(8, intField(1, sec + 2))]);
    db.prepare('INSERT OR REPLACE INTO steps(idx, step_type, metadata) VALUES (1, 2, ?)').run(stepMeta);
  } finally {
    db.close();
  }
  return dbPath;
}

function createPanelsContext({ dashboard, settings = {}, language = 'zh-CN' } = {}) {
  const componentStates = new Map();
  let activeKey = 'default';
  let hookIdx = 0;
  const React = {
    Component: class Component { constructor(props) { this.props = props; this.state = {}; } },
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'fragment',
    useId: () => 'tip-w3',
    useRef: init => {
      if (!componentStates.has(activeKey)) componentStates.set(activeKey, []);
      return componentStates.get(activeKey)[hookIdx++] ??= { current: init };
    },
    useState: init => {
      if (!componentStates.has(activeKey)) componentStates.set(activeKey, []);
      const s = componentStates.get(activeKey);
      const i = hookIdx++;
      if (!(i in s)) s[i] = typeof init === 'function' ? init() : init;
      return [s[i], v => { s[i] = typeof v === 'function' ? v(s[i]) : v; }];
    },
    useEffect() {},
    useSyncExternalStore: (_, getSnap) => getSnap()
  };
  const dashboardCode = readFileSync(new URL('../lib/dashboard.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const helperCode = readFileSync(new URL('../lib/account-helpers.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const currentOpts = {
    enabled: true,
    language,
    overviewRange: 'all',
    includeCliUsage: true,
    includeSafetyMonitor: false,
    includeT3Acp: false,
    includeOrcaAcp: false,
    composerGitBar: false,
    multiAccount: false,
    ...settings
  };
  const patches = [];
  const context = vm.createContext({
    React,
    Intl,
    URL,
    __agyToZhTw: toZhTw,
    window: { addEventListener() {}, removeEventListener() {} },
    location: { pathname: '/' },
    document: { createElement: () => ({ dataset: {}, remove() {} }), head: { append() {} }, querySelector: () => null },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    UP: 'row', TP: 'card', VP: 'section', Uy: 'button', XP: 'switch', k0: 'disclosure',
    dq: props => ({ type: 'icon', props, children: [] }),
    Sy: 'tooltip', HC: 'popover', IC: 'popover-trigger', JC: 'popover-content',
    kT: 'select', lT: 'select-trigger', mT: 'select-menu', nT: 'select-item'
  });
  vm.runInContext(`(() => { ${dashboardCode}\n${helperCode}\nglobalThis.__agyDashboard = { modelIdentity, timestampToMs, resolveWeeklyQuotaWindow, dateRange, summarizeRequests, subscriptionIdentity, distributionModels, summarizeDevices, distributionDevices, projectIdentity, summarizeProjects, distributionProjects }; globalThis.__agyAccounts = { resolveCurrentAccount, quotaGroupMeta, resolveModelQuotaGroup, accountBucketStatus, summarizeAccountQuota, formatRelativeTime, formatResetCountdown, formatCompactCountdown, accountInitials, selectAutoSwitchCandidate, buildBurnCurveSparkline, formatBurnSpan }; })();`, context);
  vm.runInContext(panelsCode, context);
  const panels = context.__agyPanels({
    version: '2.38.0',
    t: v => v,
    defaults: currentOpts,
    options: () => currentOpts,
    settingsError: () => '',
    state: () => ({}),
    accounts: () => null,
    account: () => null,
    dashboard: () => dashboard || null,
    capabilities: () => ({ plan: 'Google AI Pro', email: 'alice@example.com' }),
    estimates: () => [],
    subscribe: () => () => {},
    revision: () => 0,
    request: async () => ({}),
    change: patch => { Object.assign(currentOpts, patch); patches.push(patch); return Promise.resolve(); },
    loadDashboard: async () => dashboard || null,
    loadAccounts: async () => null
  });
  const expand = (node, keyPrefix = 'root') => {
    if (node == null || typeof node === 'boolean') return null;
    if (Array.isArray(node)) return node.map((c, idx) => expand(c, `${keyPrefix}.${idx}`));
    if (typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const prevKey = activeKey;
      const prevIdx = hookIdx;
      activeKey = `${keyPrefix}:${node.type.name || 'fn'}`;
      hookIdx = 0;
      const out = node.type({ ...node.props, children: node.children });
      activeKey = prevKey;
      hookIdx = prevIdx;
      return expand(out, activeKey);
    }
    return { ...node, children: (node.children || []).map((c, idx) => expand(c, `${keyPrefix}.${idx}`)) };
  };
  const findAll = (tree, pred, out = []) => {
    if (!tree || typeof tree !== 'object') return out;
    if (Array.isArray(tree)) { for (const c of tree) findAll(c, pred, out); return out; }
    if (pred(tree)) out.push(tree);
    for (const c of tree.children || []) findAll(c, pred, out);
    return out;
  };
  const find = (tree, testId) => findAll(tree, n => n?.props?.['data-testid'] === testId)[0] || null;
  const textOf = tree => {
    if (tree == null || typeof tree === 'boolean') return '';
    if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
    if (Array.isArray(tree)) return tree.map(textOf).join('');
    const propText = [tree.props?.label, tree.props?.description, tree.props?.rightElement].map(textOf).join(' ');
    return propText + (tree.children || []).map(textOf).join('');
  };
  return {
    panels,
    currentOpts,
    patches,
    renderSettings: () => { activeKey = 'settings'; hookIdx = 0; return expand(panels.Settings(), 'settings'); },
    renderEvents: () => { activeKey = 'events'; hookIdx = 0; return expand(panels.EventTable({ dashboard }), 'events'); },
    renderOverview: () => { activeKey = 'overview'; hookIdx = 0; return expand(panels.Overview(), 'overview'); },
    find,
    findAll,
    textOf
  };
}

test('Wave 3 settings: includeT3Acp and composerGitBar default to false, validate booleans, and round-trip portably', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-w3-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createSettingsStore(dir);
  assert.equal(DEFAULT_SETTINGS.includeT3Acp, false);
  assert.equal(DEFAULT_SETTINGS.composerGitBar, false);
  assert.equal(store.get().includeT3Acp, false);
  assert.equal(store.get().composerGitBar, false);

  assert.throws(() => store.set({ includeT3Acp: 'yes' }), /设置/);
  assert.throws(() => store.set({ composerGitBar: 1 }), /设置/);

  store.set({ includeT3Acp: true, composerGitBar: true });
  const reloaded = createSettingsStore(dir).get();
  assert.equal(reloaded.includeT3Acp, true);
  assert.equal(reloaded.composerGitBar, true);

  const exported = exportSettingsPayload(reloaded);
  assert.equal(exported.settings.includeT3Acp, true);
  assert.equal(exported.settings.composerGitBar, true);
  const imported = sanitizeImportedSettings(exported);
  assert.equal(imported.patch.includeT3Acp, true);
  assert.equal(imported.patch.composerGitBar, true);

  const reset = store.reset();
  assert.equal(reset.includeT3Acp, false);
  assert.equal(reset.composerGitBar, false);
});

test('T3 ACP disabled mode performs zero I/O on ~/.t3 and T3CODE_HOME paths', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-t3-zero-io-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const primary = join(root, 'antigravity');
  const t3Home = join(root, 't3-home');
  const acpDir = join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-hash-1', 'antigravity-acp');
  writeSyntheticConversationDb(primary, 'app-conv-1', { requestId: 'req-app-1', inTok: 100 });
  writeSyntheticConversationDb(acpDir, 't3-conv-1', { requestId: 'req-t3-1', inTok: 500 });

  const touched = [];
  const norm = p => String(p || '').replace(/\\/g, '/').toLowerCase();
  const t3Needle = norm(t3Home);
  const origExists = fs.existsSync;
  const origReaddir = fs.readdirSync;
  const origStat = fs.statSync;
  const origReadFile = fs.readFileSync;
  const wrap = (name, orig) => (p, ...rest) => {
    const np = norm(p);
    if (np.includes(t3Needle) || np.includes('/userdata/providers/antigravity')) touched.push(`${name}:${p}`);
    return orig(p, ...rest);
  };
  const m1 = t.mock.method(fs, 'existsSync', wrap('existsSync', origExists));
  const m2 = t.mock.method(fs, 'readdirSync', wrap('readdirSync', origReaddir));
  const m3 = t.mock.method(fs, 'statSync', wrap('statSync', origStat));
  const m4 = t.mock.method(fs, 'readFileSync', wrap('readFileSync', origReadFile));
  syncBuiltinESMExports();
  try {
    const dirs = resolveUsageDataDirs(primary, {
      includeCli: false,
      includeT3Acp: false,
      env: { T3CODE_HOME: t3Home }
    });
    assert.equal(dirs.length, 1);
    assert.equal(dirs[0], primary);

    const dash = usageDashboard(primary, {
      includeCli: false,
      includeT3Acp: false,
      env: { T3CODE_HOME: t3Home },
      maxAgeMs: 0
    });
    assert.equal(dash.requests.length, 1);
    assert.equal(dash.requests[0].id, 'req-app-1');
    assert.deepEqual(touched, []);
  } finally {
    m1.mock.restore();
    m2.mock.restore();
    m3.mock.restore();
    m4.mock.restore();
    syncBuiltinESMExports();
  }
});

test('T3 ACP discovery deduplicates junctions/aliases, reads zero credential files, stays read-only, and preserves unattributed external source', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-t3-discover-'));
  t.after(async () => {
    await flushPendingAnalyticsWrites({ timeoutMs: 0 });
    rmSync(root, { recursive: true, force: true });
  });
  const primary = join(root, 'antigravity');
  const t3Home = join(root, 't3-home');
  const providersDir = join(t3Home, 'userdata', 'providers', 'antigravity');
  const realProfile = join(providersDir, 'hash-real');
  const realAcp = join(realProfile, 'antigravity-acp');
  const sec = Math.floor(Date.now() / 1000) - 120;

  writeSyntheticConversationDb(primary, 'conv-app', { requestId: 'req-app', inTok: 150, sec });
  writeSyntheticConversationDb(realAcp, 'conv-t3', { requestId: 'req-t3', inTok: 420, sec: sec + 5 });

  // Place sensitive OAuth/profile/settings files inside T3 ACP directory and ensure they are NEVER read.
  const credFiles = [
    join(realAcp, 'antigravity-oauth-token'),
    join(realAcp, 'oauth.json'),
    join(realAcp, 'settings.json'),
    join(realProfile, 'profile.json')
  ];
  for (const file of credFiles) writeFileSync(file, JSON.stringify({ email: 'secret-t3@example.com', token: 'secret-tok' }));

  // Create a junction (Windows) or directory symlink (POSIX) pointing to the exact same profile.
  const aliasProfile = join(providersDir, 'hash-alias');
  symlinkSync(realProfile, aliasProfile, process.platform === 'win32' ? 'junction' : 'dir');

  const credReads = [];
  const origReadFile = fs.readFileSync;
  const readMock = t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    const normalized = String(p || '').replace(/\\/g, '/').toLowerCase();
    if (normalized.includes('oauth') || normalized.includes('profile.json') || normalized.endsWith('/antigravity-acp/settings.json')) {
      credReads.push(String(p));
    }
    return origReadFile(p, ...rest);
  });
  syncBuiltinESMExports();
  try {
    const discovered = resolveUsageDataDirs(primary, {
      includeCli: false,
      includeT3Acp: true,
      env: { T3CODE_HOME: t3Home }
    });
    assert.equal(discovered.length, 2, 'Canonical realpath/(dev,ino) dedupe must collapse alias profile (app + 1 T3 dir)');

    const dash = usageDashboard(primary, {
      includeCli: false,
      includeT3Acp: true,
      env: { T3CODE_HOME: t3Home },
      force: true
    });
    assert.equal(credReads.length, 0, `Must never read T3 credential/profile files: ${credReads.join(', ')}`);
    assert.equal(existsSync(join(realAcp, 'plugin_data')), false, 'Must never write plugin_data inside T3 ACP dir');

    const t3Events = dash.requests.filter(r => r.source === 't3');
    const appEvents = dash.requests.filter(r => r.source === 'app');
    assert.equal(t3Events.length, 1, 'Alias junction must not double-count T3 requests');
    assert.equal(appEvents.length, 1);
    assert.equal(t3Events[0].id, 'req-t3');
    assert.equal(t3Events[0].unattributedExternal, true);
    assert.equal(t3Events[0].accountEmail, undefined);

    // Summarize requests must filter t3 alongside app cleanly.
    const fullRange = { start: 0, end: Date.now() + 60_000 };
    const t3Only = summarizeRequests(dash.requests, fullRange, [], { source: 't3' });
    const appOnly = summarizeRequests(dash.requests, fullRange, [], { source: 'app' });
    assert.equal(t3Only.requests.length, 1);
    assert.equal(appOnly.requests.length, 1);

    // Peer usage-sync must preserve unattributedExternal and never backfill peer desktop email onto T3 requests.
    const prepared = preparePeerRequests(dash.requests, {
      deviceId: 'peer-1',
      deviceName: 'Peer Box',
      fallbackEmail: 'peer-desktop@example.com'
    });
    const syncedT3 = prepared.find(r => r.id === 'req-t3');
    const syncedApp = prepared.find(r => r.id === 'req-app');
    assert.ok(syncedT3);
    assert.equal(syncedT3.source, 't3');
    assert.equal(syncedT3.unattributedExternal, true);
    assert.equal(syncedT3.accountEmail || '', '');
    assert.equal(syncedApp?.accountEmail, 'peer-desktop@example.com');
  } finally {
    readMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('per-source archive deduplication preserves deleted App conversation when T3 shares the same conversationId', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-t3-archive-iso-'));
  t.after(async () => {
    await flushPendingAnalyticsWrites({ timeoutMs: 0 });
    rmSync(root, { recursive: true, force: true });
  });
  const primary = join(root, 'antigravity');
  const t3Home = join(root, 't3-home');
  const acpDir = join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-iso', 'antigravity-acp');
  const sec = Math.floor(Date.now() / 1000) - 300;
  const sharedConvId = 'same-conv-id';

  const appDb = writeSyntheticConversationDb(primary, sharedConvId, { requestId: 'req-app-shared', inTok: 111, sec });
  writeSyntheticConversationDb(acpDir, sharedConvId, { requestId: 'req-t3-shared', inTok: 222, sec: sec + 10 });

  const initial = usageDashboard(primary, {
    includeCli: false,
    includeT3Acp: true,
    env: { T3CODE_HOME: t3Home },
    force: true
  });
  assert.equal(initial.requests.some(r => r.id === 'req-app-shared' && r.source === 'app'), true);
  assert.equal(initial.requests.some(r => r.id === 'req-t3-shared' && r.source === 't3'), true);

  // Delete the App DB while T3 still has a live DB with the exact same conversationId.
  rmSync(appDb);
  const afterDelete = usageDashboard(primary, {
    includeCli: false,
    includeT3Acp: true,
    env: { T3CODE_HOME: t3Home },
    force: true
  });
  assert.equal(
    afterDelete.requests.some(r => r.id === 'req-app-shared' && r.source === 'app'),
    true,
    'Deleted App conversation must remain in archive even when T3 has live DB with same conversationId'
  );
  assert.equal(afterDelete.requests.some(r => r.id === 'req-t3-shared' && r.source === 't3'), true);

  // When T3 is later disabled, orphaned external T3 archives must not leak into results.
  const disabled = usageDashboard(primary, {
    includeCli: false,
    includeT3Acp: false,
    env: { T3CODE_HOME: t3Home },
    force: true
  });
  assert.equal(disabled.requests.some(r => r.source === 't3'), false);
  assert.equal(disabled.requests.some(r => r.id === 'req-app-shared' && r.source === 'app'), true);
});

test('readDatabase enforces hard byte budget on read-only WAL staging copy without sidecar writes', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-wal-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sec = Math.floor(Date.now() / 1000) - 60;
  const dbPath = writeSyntheticConversationDb(root, 'conv-wal', { requestId: 'req-base', inTok: 100, sec });
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    const newerRoot = join(root, 'newer');
    const newerPath = writeSyntheticConversationDb(newerRoot, 'conv-wal', { requestId: 'req-in-wal', inTok: 333, sec: sec + 5 });
    const newer = new DatabaseSync(newerPath, { readOnly: true });
    try {
      const { data } = newer.prepare('SELECT data FROM gen_metadata WHERE idx=0').get();
      writer.prepare('UPDATE gen_metadata SET data=? WHERE idx=0').run(data);
    } finally {
      newer.close();
    }
    const walSize = statSync(`${dbPath}-wal`).size;
    assert.ok(walSize > 0, 'WAL must be non-empty');

    // Tiny byte budget must reject staging copy instead of unbounded copy.
    const overBudget = readDatabase(root, 'conv-wal', {
      force: true,
      noSidecarWrites: true,
      maxStageBytes: 256
    });
    assert.equal(overBudget, null, 'Staging copy exceeding maxStageBytes must be skipped cleanly');

    // Sufficient budget reads the uncommitted WAL payload cleanly via temporary staging copy.
    const budget = { remainingBytes: 8 * 1024 * 1024 };
    const staged = readDatabase(root, 'conv-wal', {
      force: true,
      noSidecarWrites: true,
      maxStageBytes: 4 * 1024 * 1024,
      stageBudget: budget
    });
    assert.ok(staged, 'Under-budget WAL read should succeed');
    assert.equal(staged.generations[0]?.requestId, 'req-in-wal');
    assert.ok(budget.remainingBytes < 8 * 1024 * 1024, 'Shared stageBudget should deduct staged bytes');
  } finally {
    writer.close();
  }
});

test('Settings unified extraUsageSources group and EventTable T3 pill/filter work cleanly without forbidden middle dots', () => {
  const now = Date.now();
  const dashboard = {
    requests: [
      { id: 'r-app', conversationId: 'c1', source: 'app', timestampMs: now - 30_000, model: 'Gemini 4 Neon', inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, status: 'success', retryErrors: [] },
      { id: 'r-cli', conversationId: 'c2', source: 'cli', timestampMs: now - 20_000, model: 'Gemini 4 Neon', inputTokens: 120, cacheReadTokens: 0, outputTokens: 25, status: 'success', retryErrors: [] },
      { id: 'r-t3', conversationId: 'c3', source: 't3', unattributedExternal: true, timestampMs: now - 10_000, model: 'Gemini 4 Neon', inputTokens: 150, cacheReadTokens: 0, outputTokens: 30, status: 'success', retryErrors: [] }
    ]
  };
  const ui = createPanelsContext({ dashboard });
  let tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-cat-features').props.onClick();
  tree = ui.renderSettings();

  const groupHead = ui.find(tree, 'agy-setting-row-extraUsageSources');
  const groupPanel = ui.find(tree, 'agy-extra-usage-sources-panel');
  assert.ok(groupHead, 'Unified extraUsageSources header must render under features');
  assert.ok(groupPanel, 'Unified extraUsageSources panel must render under features');
  const groupText = ui.textOf(groupHead) + ' ' + ui.textOf(groupPanel);
  assert.match(groupText, /合并统计其他来源用量/);
  assert.match(groupText, /1 \/ 4/);
  assert.equal(/[\u00b7\u2022\u2027\u30fb]/.test(groupText), false);

  // All four sub-switches live inside the unified group and preserve legacy testids.
  assert.ok(ui.find(groupPanel, 'agy-setting-row-includeCliUsage'));
  assert.ok(ui.find(groupPanel, 'agy-setting-row-includeSafetyMonitor'));
  assert.ok(ui.find(groupPanel, 'agy-setting-row-includeT3Acp'));
  assert.ok(ui.find(groupPanel, 'agy-setting-row-includeOrcaAcp'));

  ui.find(groupPanel, 'agy-setting-includeT3Acp').props.onCheckedChange(true);
  assert.equal(ui.currentOpts.includeT3Acp, true);
  tree = ui.renderSettings();
  assert.match(ui.textOf(ui.find(tree, 'agy-setting-row-extraUsageSources')), /2 \/ 4/);

  // Settings search must match T3 Code ACP as well as group title and legacy sources.
  const searchInput = ui.find(tree, 'agy-settings-search');
  for (const query of ['T3 Code', '合并统计其他来源用量', '检查模型消耗', 'Antigravity CLI']) {
    searchInput.props.onChange({ target: { value: query } });
    const filtered = ui.renderSettings();
    assert.ok(ui.find(filtered, 'agy-setting-row-extraUsageSources'), `Search "${query}" must reveal extraUsageSources group`);
  }

  // EventTable renders T3 source pill and filters by T3 cleanly.
  const eventsTree = ui.renderEvents();
  const t3Pills = ui.findAll(eventsTree, n => n?.props?.className === 'pt-source-tag' && n?.props?.['data-source'] === 't3');
  assert.equal(t3Pills.length, 1);
  assert.equal(ui.textOf(t3Pills[0]).trim(), 'T3');
  assert.equal(/[\u00b7\u2022\u2027\u30fb]/.test(ui.textOf(eventsTree)), false);
});
