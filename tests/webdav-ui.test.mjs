import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { DEFAULT_SETTINGS, NON_PORTABLE_SETTING_KEYS } from '../lib/settings.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/;

function mountSettingsPanels(initialOptions = {}, webdavApi = {}, { isRemoteSsh = false } = {}) {
  let options = { ...DEFAULT_SETTINGS, language: 'zh-CN', ...initialOptions };
  const hooksByComponent = new Map();
  let activeKey = '';
  let hookIdx = 0;

  const pendingEffects = [];

  function runEffects() {
    while (pendingEffects.length) {
      const fn = pendingEffects.shift();
      try { fn(); } catch {}
    }
  }

  function renderNode(node, path = 'root') {
    if (node == null || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map((child, i) => renderNode(child, `${path}[${i}]`));
    if (typeof node.type === 'function') {
      const compKey = `${path}:${node.type.name || 'anon'}:${node.key ?? ''}`;
      const prevKey = activeKey;
      const prevIdx = hookIdx;
      activeKey = compKey;
      hookIdx = 0;
      if (!hooksByComponent.has(compKey)) hooksByComponent.set(compKey, []);
      const out = renderNode(node.type(node.props || {}), compKey);
      activeKey = prevKey;
      hookIdx = prevIdx;
      return out;
    }
    const props = node.props ? { ...node.props } : {};
    if (props.children !== undefined) props.children = renderNode(props.children, `${path}.${String(node.type)}`);
    if (props.rightElement !== undefined) props.rightElement = renderNode(props.rightElement, `${path}.right`);
    if (props.extraContent !== undefined) props.extraContent = renderNode(props.extraContent, `${path}.extra`);
    return { ...node, props };
  }

  const React = {
    createElement(type, props, ...children) {
      const flat = children.length <= 1 ? children[0] : children;
      return { type, key: props?.key, props: { ...(props || {}), ...(children.length ? { children: flat } : {}) } };
    },
    useState(init) {
      const list = hooksByComponent.get(activeKey);
      const idx = hookIdx++;
      if (!(idx in list)) list[idx] = typeof init === 'function' ? init() : init;
      return [list[idx], val => { list[idx] = typeof val === 'function' ? val(list[idx]) : val; }];
    },
    useRef(init) {
      const list = hooksByComponent.get(activeKey);
      const idx = hookIdx++;
      if (!(idx in list)) list[idx] = { current: init };
      return list[idx];
    },
    useEffect(fn, deps) {
      const list = hooksByComponent.get(activeKey);
      const idx = hookIdx++;
      const prev = list[idx];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        list[idx] = { deps };
        pendingEffects.push(fn);
      }
    },
    useLayoutEffect() { hookIdx++; },
    useId() { return 'id-test'; },
    useSyncExternalStore(_sub, getSnap) { return getSnap(); }
  };

  const tagComp = name => props => React.createElement(name, props, props?.children);
  const document = {
    head: { append() {} },
    body: { append() {} },
    createElement: tag => ({ tag, style: {}, dataset: {}, remove() {}, click() {} })
  };

  const context = vm.createContext({
    React,
    document,
    navigator: { platform: 'Win32', userAgent: 'Antigravity/2.35.0', clipboard: { writeText: async () => {} } },
    __agyToZhTw: toZhTw,
    __agyDashboard: {},
    __agyAccounts: {},
    UP: tagComp('UP'),
    XP: tagComp('XP'),
    TP: tagComp('TP'),
    VP: tagComp('VP'),
    Uy: tagComp('Uy'),
    HC: tagComp('HC'),
    IC: tagComp('IC'),
    JC: tagComp('JC'),
    KC: tagComp('KC'),
    GC: tagComp('GC'),
    dq: tagComp('dq'),
    Sy: tagComp('Sy'),
    Wz: tagComp('Wz'),
    kT: tagComp('kT'),
    lT: tagComp('lT'),
    mT: tagComp('mT'),
    nT: tagComp('nT'),
    setTimeout,
    clearTimeout
  });

  for (const file of ['lib/native-webdav-security.js', 'lib/native-webdav-panel.js', 'lib/native-panels.js']) {
    vm.runInContext(readFileSync(file, 'utf8'), context);
  }

  let rev = 1;
  const env = {
    platform: 'win32',
    t: s => s,
    options: () => options,
    defaults: DEFAULT_SETTINGS,
    revision: () => rev,
    subscribe: () => () => {},
    settingsError: () => '',
    state: () => ({ contextWindow: { maxTokens: 0 } }),
    dashboard: () => ({}),
    change: async patch => { options = { ...options, ...patch }; rev += 1; },
    isRemoteSsh: () => Boolean(isRemoteSsh),
    webdav: webdavApi,
    updateState: () => ({ version: '2.19.12', status: 'idle' }),
    about: () => ({ version: '2.19.12', repo: 'https://github.com/WhiteBr1ck/agy-powertools' })
  };

  const panels = context.__agyPanels(env);

  function walk(node, visit) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(c => walk(c, visit)); return; }
    visit(node);
    if (node.props) {
      walk(node.props.children, visit);
      walk(node.props.rightElement, visit);
      walk(node.props.extraContent, visit);
    }
  }

  function find(tree, testId) {
    let found = null;
    walk(tree, n => { if (!found && n.props?.['data-testid'] === testId) found = n; });
    return found;
  }

  function collectText(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    if (typeof node === 'object') {
      const p = node.props || {};
      return [p.label, p.description, p.children, p.rightElement, p.extraContent].map(collectText).filter(Boolean).join(' ');
    }
    return '';
  }

  return {
    renderSettings: () => {
      let tree = renderNode(React.createElement(panels.Settings, {}));
      for (let i = 0; i < 3 && pendingEffects.length; i++) {
        runEffects();
        tree = renderNode(React.createElement(panels.Settings, {}));
      }
      return tree;
    },
    find,
    collectText,
    setOptions: patch => { options = { ...options, ...patch }; rev += 1; }
  };
}

test('WebDAV settings keys exist in DEFAULT_SETTINGS and are non-portable', () => {
  const keys = [
    'webdavEnabled', 'webdavAutoSync', 'webdavUrl', 'webdavUsername', 'webdavRemoteDir', 'webdavRetentionDays',
    'webdavSyncSettings', 'webdavSyncCustomCss', 'webdavSyncCustomI18n', 'webdavSyncAccountsMeta',
    'webdavSyncAccountCredentials', 'webdavSyncAiProviders'
  ];
  for (const key of keys) {
    assert.equal(Object.hasOwn(DEFAULT_SETTINGS, key), true, `Missing DEFAULT_SETTINGS.${key}`);
    assert.equal(NON_PORTABLE_SETTING_KEYS.has(key), true, `${key} must be in NON_PORTABLE_SETTING_KEYS`);
  }
  assert.equal(DEFAULT_SETTINGS.webdavEnabled, false);
  assert.equal(DEFAULT_SETTINGS.webdavSyncAccountCredentials, false);
  assert.equal(DEFAULT_SETTINGS.webdavSyncAiProviders, false);
});

test('WebDAV Sync tab renders between Accounts & Proxy and System, prevents initial flash, supports auto-unlock state & search, and contains zero middle dots', async () => {
  // 1. Before status loads (status === null), MUST render calm loading state and NEVER flash enable form!
  const loadingUi = mountSettingsPanels({ webdavEnabled: false }, {});
  let loadingTree = loadingUi.renderSettings();
  loadingUi.find(loadingTree, 'agy-settings-cat-webdav').props.onClick();
  loadingTree = loadingUi.renderSettings();
  assert.ok(loadingUi.find(loadingTree, 'agy-webdav-master-loading'));
  assert.equal(loadingUi.find(loadingTree, 'agy-webdav-master-enable-form'), null);
  assert.equal(loadingUi.find(loadingTree, 'agy-webdav-master-unlock-box'), null);
  assert.equal(FORBIDDEN_DOT_RE.test(loadingUi.collectText(loadingTree)), false);

  // 2. While auto-unlocking from OS keyring, MUST show calm auto-unlocking status and NEVER flash unlock input!
  const autoUnlockStatus = {
    enabled: true,
    hasPassword: true,
    keyring: { supported: true, available: true, backend: 'win32-dpapi', warming: true, hasPersistedFile: true },
    masterPassword: { enabled: true, unlocked: false, autoUnlocking: true, rememberInKeyring: true, passwordHint: '' }
  };
  const autoUi = mountSettingsPanels({ webdavEnabled: true }, { status: async () => autoUnlockStatus });
  let autoTree = autoUi.renderSettings();
  await new Promise(r => setTimeout(r, 10));
  autoUi.find(autoTree, 'agy-settings-cat-webdav').props.onClick();
  autoTree = autoUi.renderSettings();
  await new Promise(r => setTimeout(r, 10));
  autoTree = autoUi.renderSettings();
  assert.ok(autoUi.find(autoTree, 'agy-webdav-master-autounlocking'));
  assert.equal(autoUi.find(autoTree, 'agy-webdav-master-unlock-box'), null);
  // Clicking manual override reveals unlock input on demand
  autoUi.find(autoTree, 'agy-webdav-master-manual-override-btn').props.onClick();
  autoTree = autoUi.renderSettings();
  assert.ok(autoUi.find(autoTree, 'agy-webdav-master-unlock-box'));
  assert.equal(FORBIDDEN_DOT_RE.test(autoUi.collectText(autoTree)), false);

  // 3. Normal loaded state (passphrase-free)
  const readyStatus = {
    enabled: false,
    hasPassword: false,
    keyring: { supported: true, available: true, backend: 'win32-dpapi', warming: false, hasPersistedFile: false },
    masterPassword: { enabled: false, unlocked: false, autoUnlocking: false, rememberInKeyring: false, passwordHint: '' }
  };
  const ui = mountSettingsPanels({ webdavEnabled: false }, { status: async () => readyStatus });
  let tree = ui.renderSettings();
  const catNav = ui.find(tree, 'agy-settings-categories');
  assert.ok(catNav);
  const tabIds = catNav.props.children.map(btn => btn.props['data-testid']);
  assert.deepEqual(tabIds, [
    'agy-settings-cat-general',
    'agy-settings-cat-beams',
    'agy-settings-cat-features',
    'agy-settings-cat-accounts',
    'agy-settings-cat-webdav',
    'agy-settings-cat-system',
    'agy-settings-cat-beta'
  ]);
  assert.equal(ui.collectText(ui.find(tree, 'agy-settings-cat-webdav')).trim(), 'WebDAV 同步');

  // Switch to WebDAV tab (disabled state: config fields collapsed 0px, master password section visible in same tab)
  ui.find(tree, 'agy-settings-cat-webdav').props.onClick();
  tree = ui.renderSettings();
  await new Promise(r => setTimeout(r, 10));
  tree = ui.renderSettings();
  assert.ok(ui.find(tree, 'agy-webdav-panel'));
  assert.ok(ui.find(tree, 'agy-setting-webdavEnabled'));
  assert.equal(ui.find(tree, 'agy-webdav-config-fields'), null);
  assert.ok(ui.find(tree, 'agy-webdav-master-header'));
  assert.ok(ui.find(tree, 'agy-webdav-master-enable-form'));
  assert.equal(FORBIDDEN_DOT_RE.test(ui.collectText(tree)), false);

  // Enabled state with HTTP LAN address shows HTTP warning and locks sensitive sync scopes when master password unset
  ui.setOptions({ webdavEnabled: true, webdavUrl: 'http://192.168.1.50:5005/dav' });
  tree = ui.renderSettings();
  assert.ok(ui.find(tree, 'agy-webdav-config-fields'));
  assert.ok(ui.find(tree, 'agy-webdav-http-warning'));
  assert.equal(ui.find(tree, 'agy-webdav-scope-syncAiProviders').props['data-locked'], 'true');
  assert.equal(ui.find(tree, 'agy-webdav-scope-syncAccountCredentials').props['data-locked'], 'true');
  assert.equal(ui.find(tree, 'agy-webdav-scope-syncSettings').props['data-locked'], undefined);
  assert.equal(FORBIDDEN_DOT_RE.test(ui.collectText(tree)), false);

  // Cross-category search from general tab finds WebDAV & master password
  ui.find(tree, 'agy-settings-cat-general').props.onClick();
  tree = ui.renderSettings();
  ui.find(tree, 'agy-settings-search').props.onChange({ target: { value: '主密码' } });
  tree = ui.renderSettings();
  assert.ok(ui.find(tree, 'agy-webdav-panel'));
  assert.equal(ui.find(tree, 'agy-webdav-ssh-unsupported'), null);

  // Remote SSH window (isRemoteSsh() === true) renders SSH unsupported notice cleanly
  const sshUi = mountSettingsPanels({ webdavEnabled: false }, {}, { isRemoteSsh: true });
  let sshTree = sshUi.renderSettings();
  sshUi.find(sshTree, 'agy-settings-cat-webdav').props.onClick();
  sshTree = sshUi.renderSettings();
  assert.ok(sshUi.find(sshTree, 'agy-webdav-ssh-unsupported'));
  assert.equal(sshUi.find(sshTree, 'agy-setting-webdavEnabled'), null);
});
