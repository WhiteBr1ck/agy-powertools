import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSettingsStore, DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { createAiProvidersStore } from '../lib/ai-providers-store.mjs';
import { createWebdavSyncCoordinator } from '../lib/webdav-sync.mjs';
import { handleWebdavRpc } from '../lib/webdav-rpc.mjs';
import { startNativeIntegration } from '../lib/native-host.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/;

function startNutstoreMockServer({ expectedUser = 'alice', expectedPass = 'app-pass-123' } = {}) {
  const dirs = new Set(['/dav', '/dav/我的坚果云']);
  const files = new Map();
  const expectedAuth = `Basic ${Buffer.from(`${expectedUser}:${expectedPass}`, 'utf8').toString('base64')}`;

  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="WebDAV"' });
      res.end('Unauthorized');
      return;
    }
    const rawPath = (req.url || '/').split('?')[0];
    const cleanPath = decodeURIComponent(rawPath).replace(/\/+$/, '') || '/';
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    if (req.method === 'OPTIONS') {
      res.writeHead(200, { DAV: '1,2', Allow: 'OPTIONS,PROPFIND,MKCOL,GET,PUT,DELETE' });
      res.end();
      return;
    }
    if (req.method === 'MKCOL') {
      // Simulate Nutstore: top-level MKCOL under /dav returns 405!
      if (/^\/dav\/[^/]+$/.test(cleanPath) && !dirs.has(cleanPath)) {
        res.writeHead(405);
        res.end('Method Not Allowed on root');
        return;
      }
      if (dirs.has(cleanPath)) {
        res.writeHead(405);
        res.end('Already exists');
        return;
      }
      const parent = cleanPath.slice(0, cleanPath.lastIndexOf('/')) || '/';
      if (!dirs.has(parent)) {
        res.writeHead(409);
        res.end('ancestors-not-found');
        return;
      }
      dirs.add(cleanPath);
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === 'PROPFIND') {
      if (!dirs.has(cleanPath)) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const depth = String(req.headers.depth || '0');
      const items = [`<d:response><d:href>${encodeURI(cleanPath)}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`];
      if (depth === '1') {
        const prefix = `${cleanPath}/`;
        for (const d of dirs) {
          if (!d.startsWith(prefix)) continue;
          const rel = d.slice(prefix.length);
          if (!rel || rel.includes('/')) continue;
          items.push(`<d:response><d:href>${encodeURI(d)}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
        }
        for (const [p, entry] of files.entries()) {
          if (!p.startsWith(prefix)) continue;
          const rel = p.slice(prefix.length);
          if (!rel || rel.includes('/')) continue;
          items.push(`<d:response><d:href>${encodeURI(p)}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${entry.bytes.length}</d:getcontentlength><d:getlastmodified>${new Date(entry.mtime).toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
        }
      }
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${items.join('')}</d:multistatus>`);
      return;
    }
    if (req.method === 'PUT') {
      const parent = cleanPath.slice(0, cleanPath.lastIndexOf('/')) || '/';
      if (!dirs.has(parent)) { res.writeHead(409); res.end(); return; }
      files.set(cleanPath, { bytes: body, mtime: Date.now() });
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === 'GET') {
      const entry = files.get(cleanPath);
      if (!entry) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(entry.bytes);
      return;
    }
    if (req.method === 'DELETE') {
      if (!files.has(cleanPath)) { res.writeHead(404); res.end(); return; }
      files.delete(cleanPath);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/dav`,
        files,
        dirs,
        close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); })
      });
    });
  });
}

function mountInteractiveSettings({ settingsStore, webdavSync }) {
  const hooksByComponent = new Map();
  let activeKey = '';
  let hookIdx = 0;
  const pendingEffects = [];
  let rev = 1;
  let downloadedFiles = [];

  // Mirror native-ui.js persistent webdav UI state store!
  let uiState = {
    status: null, backups: [], backupsOpen: false, issuedRecovery: null,
    feedback: null, masterFeedback: null, restoreCard: null, restoreMode: 'merge',
    manageOpen: false, op: '', listLoading: false, masterBusy: false
  };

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
    useId() { return 'id-e2e'; },
    useSyncExternalStore(_sub, getSnap) { return getSnap(); }
  };

  // Clear component hooks when a tab unmounts (simulating real React conditional unmount!)
  function pruneUnmountedHooks(prevMountedSet, nextMountedSet) {
    for (const key of prevMountedSet) {
      if (!nextMountedSet.has(key)) hooksByComponent.delete(key);
    }
  }
  let lastMounted = new Set();
  function renderNodeTracking(node, path = 'root', seen = new Set()) {
    if (node == null || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map((child, i) => renderNodeTracking(child, `${path}[${i}]`, seen));
    if (typeof node.type === 'function') {
      const compKey = `${path}:${node.type.name || 'anon'}:${node.key ?? ''}`;
      seen.add(compKey);
      const prevKey = activeKey;
      const prevIdx = hookIdx;
      activeKey = compKey;
      hookIdx = 0;
      if (!hooksByComponent.has(compKey)) hooksByComponent.set(compKey, []);
      const out = renderNodeTracking(node.type(node.props || {}), compKey, seen);
      activeKey = prevKey;
      hookIdx = prevIdx;
      return out;
    }
    const props = node.props ? { ...node.props } : {};
    if (props.children !== undefined) props.children = renderNodeTracking(props.children, `${path}.${String(node.type)}`, seen);
    if (props.rightElement !== undefined) props.rightElement = renderNodeTracking(props.rightElement, `${path}.right`, seen);
    if (props.extraContent !== undefined) props.extraContent = renderNodeTracking(props.extraContent, `${path}.extra`, seen);
    return { ...node, props };
  }

  const tagComp = name => props => React.createElement(name, props, props?.children);
  const document = {
    head: { append() {} },
    body: { append() {}, appendChild() {} },
    createElement: tag => ({
      tag, style: {}, dataset: {}, href: '', download: '',
      remove() {},
      click() { if (this.download) downloadedFiles.push({ download: this.download, href: this.href }); }
    })
  };

  const context = vm.createContext({
    React, document,
    navigator: { platform: 'Win32', userAgent: 'Antigravity/2.35.0', clipboard: { writeText: async () => {} } },
    __agyToZhTw: toZhTw, __agyDashboard: {}, __agyAccounts: {},
    UP: tagComp('UP'), XP: tagComp('XP'), TP: tagComp('TP'), VP: tagComp('VP'), Uy: tagComp('Uy'),
    HC: tagComp('HC'), IC: tagComp('IC'), JC: tagComp('JC'), KC: tagComp('KC'), GC: tagComp('GC'),
    dq: tagComp('dq'), Sy: tagComp('Sy'), Wz: tagComp('Wz'), kT: tagComp('kT'), lT: tagComp('lT'), mT: tagComp('mT'), nT: tagComp('nT'),
    setTimeout, clearTimeout
  });

  vm.runInContext(readFileSync(new URL('../lib/native-webdav-security.js', import.meta.url), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('../lib/native-webdav-panel.js', import.meta.url), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8'), context);

  const rpc = (method, payload = {}) => handleWebdavRpc({ method, ...payload }, { webdavSync, isSshWindow: false });
  const applyStatus = res => { if (res?.status) uiState = { ...uiState, status: res.status }; rev += 1; return res; };

  const env = {
    platform: process.platform,
    t: s => s,
    options: () => ({ ...settingsStore.get(), language: 'zh-CN' }),
    defaults: DEFAULT_SETTINGS,
    revision: () => rev,
    subscribe: () => () => {},
    settingsError: () => '',
    state: () => ({ contextWindow: { maxTokens: 0 } }),
    dashboard: () => ({}),
    change: async patch => { settingsStore.set(patch); rev += 1; },
    isRemoteSsh: () => false,
    updateState: () => ({ version: '2.19.12', status: 'idle' }),
    about: () => ({ version: '2.19.12', repo: 'https://github.com/WhiteBr1ck/agy-powertools' }),
    webdav: {
      getUiState: () => uiState,
      setUiState: patch => { uiState = typeof patch === 'function' ? patch(uiState) : { ...uiState, ...patch }; rev += 1; return uiState; },
      status: async () => { const res = await rpc('webdav.status'); uiState = { ...uiState, status: res }; rev += 1; return res; },
      saveConfig: async config => applyStatus(await rpc('webdav.saveConfig', { config })),
      test: async config => applyStatus(await rpc('webdav.test', { config })),
      list: async () => {
        const res = await rpc('webdav.list');
        uiState = { ...uiState, backups: res.backups || [], ...(res.status ? { status: res.status } : {}) };
        rev += 1;
        return res;
      },
      backupNow: async payload => applyStatus(await rpc('webdav.backupNow', payload)),
      inspectRemote: async payload => rpc('webdav.inspectRemote', payload),
      restoreConfirm: async payload => applyStatus(await rpc('webdav.restoreConfirm', payload)),
      deleteBackup: async fileName => {
        const res = await rpc('webdav.deleteBackup', { fileName });
        uiState = { ...uiState, backups: uiState.backups.filter(b => b.fileName !== fileName), ...(res.status ? { status: res.status } : {}) };
        rev += 1;
        return res;
      },
      dismissNotice: async fileName => applyStatus(await rpc('webdav.dismissNotice', { fileName })),
      masterEnable: async payload => {
        const res = await rpc('webdav.masterEnable', payload);
        uiState = {
          ...uiState,
          ...(res.status ? { status: res.status } : {}),
          ...(res.recoveryKey ? { issuedRecovery: { key: res.recoveryKey, text: res.recoveryKeyText || '' } } : {})
        };
        rev += 1;
        return res;
      },
      masterUnlock: async payload => applyStatus(await rpc('webdav.masterUnlock', payload)),
      masterLock: async () => applyStatus(await rpc('webdav.masterLock')),
      masterChange: async payload => applyStatus(await rpc('webdav.masterChange', payload)),
      masterRecover: async payload => applyStatus(await rpc('webdav.masterRecover', payload)),
      masterRegenerateRecovery: async payload => {
        const res = await rpc('webdav.masterRegenerateRecovery', payload);
        uiState = {
          ...uiState,
          ...(res.status ? { status: res.status } : {}),
          ...(res.recoveryKey ? { issuedRecovery: { key: res.recoveryKey, text: res.recoveryKeyText || '' } } : {})
        };
        rev += 1;
        return res;
      },
      masterUpdateHint: async payload => applyStatus(await rpc('webdav.masterUpdateHint', payload)),
      masterSetRemember: async payload => applyStatus(await rpc('webdav.masterSetRemember', payload)),
      masterDisable: async payload => {
        const res = await rpc('webdav.masterDisable', payload);
        uiState = { ...uiState, issuedRecovery: null };
        return applyStatus(res);
      },
      exportDecryptor: async () => rpc('webdav.exportDecryptor')
    }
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
  const find = (tree, testId) => { let hit = null; walk(tree, n => { if (!hit && n.props?.['data-testid'] === testId) hit = n; }); return hit; };
  const collectText = node => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    const p = node.props || {};
    return [p.label, p.description, p.children, p.rightElement, p.extraContent].map(collectText).filter(Boolean).join(' ');
  };

  async function render() {
    let tree;
    for (let i = 0; i < 4; i++) {
      const seen = new Set();
      tree = renderNodeTracking(React.createElement(panels.Settings, {}), 'root', seen);
      pruneUnmountedHooks(lastMounted, seen);
      lastMounted = seen;
      if (!pendingEffects.length) break;
      runEffects();
      await new Promise(r => setTimeout(r, 15));
    }
    return tree;
  }

  async function waitUntil(check, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    let lastTree = await render();
    while (Date.now() < deadline) {
      if (check(lastTree)) return lastTree;
      await new Promise(r => setTimeout(r, 25));
      lastTree = await render();
    }
    return lastTree;
  }

  return { render, waitUntil, find, collectText, getDownloaded: () => downloadedFiles, getUiState: () => uiState };
}

test('full click-by-click WebDAV + Master Password + Tab-switch persistence E2E against real HTTP Nutstore mock & real Windows DPAPI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wd-e2e-full-'));
  const srv = await startNutstoreMockServer({ expectedUser: 'alice', expectedPass: 'app-pass-123' });
  try {
    const settingsStore = createSettingsStore(dir);
    const aiProvidersStore = createAiProvidersStore(dir);
    aiProvidersStore.upsert({ id: 'prov_e2e', name: 'E2E OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-e2e-secret-999', models: ['gpt-5'] });
    writeFileSync(join(dir, 'custom.css'), '.e2e-custom { opacity: 0.9; }\n', 'utf8');
    writeFileSync(join(dir, 'accounts.json'), JSON.stringify({
      version: 2, activeId: 'acct-1',
      accounts: [{ id: 'acct-1', email: 'alice@example.com', name: 'Alice', alias: '主力', disabled: false, hasCredential: false }]
    }), 'utf8');

    const sync = createWebdavSyncCoordinator({
      dataDir: dir,
      settingsStore,
      aiProvidersStore,
      useCustomKeyring: false,
      fetcher: (url, opts) => fetch(url, opts),
      pbkdf2Iterations: process.platform === 'win32' ? 600_000 : 10_000
    });

    const ui = mountInteractiveSettings({ settingsStore, webdavSync: sync });
    let tree = await ui.render();

    // 1. Click WebDAV Sync tab -> loads status instantly (< 200ms)
    ui.find(tree, 'agy-settings-cat-webdav').props.onClick();
    tree = await ui.render();
    assert.ok(ui.find(tree, 'agy-webdav-panel'));
    assert.equal(ui.find(tree, 'agy-webdav-ssh-unsupported'), null);
    assert.equal(ui.find(tree, 'agy-webdav-config-fields'), null);
    if (process.platform === 'win32') {
      assert.equal(ui.getUiState().status?.keyring?.backend, 'win32-dpapi');
      assert.equal(ui.find(tree, 'agy-webdav-master-remember-init').props.checked, true);
    }

    // 2. Enable WebDAV -> enter Nutstore URL/user/password -> click Save & Test
    await ui.find(tree, 'agy-setting-webdavEnabled').props.onCheckedChange(true);
    tree = await ui.render();
    assert.ok(ui.find(tree, 'agy-webdav-config-fields'));
    assert.ok(ui.find(tree, 'agy-webdav-url-input'));

    ui.find(tree, 'agy-webdav-url-input').props.onChange({ target: { value: srv.url } });
    ui.find(tree, 'agy-webdav-username-input').props.onChange({ target: { value: 'alice' } });
    ui.find(tree, 'agy-webdav-password-input').props.onChange({ target: { value: 'app-pass-123' } });
    tree = await ui.render();
    assert.ok(ui.find(tree, 'agy-webdav-http-warning'));

    ui.find(tree, 'agy-webdav-test-btn').props.onClick();
    tree = await ui.waitUntil(t => Boolean(ui.find(t, 'agy-webdav-feedback')) && !ui.getUiState().op, 25000);
    assert.equal(ui.find(tree, 'agy-webdav-feedback')?.props?.['data-tone'], 'ok', `Unexpected test feedback: ${ui.collectText(ui.find(tree, 'agy-webdav-feedback'))}`);
    // Nutstore 405 auto-resolved into 我的坚果云/AgyPowertoolsBackups!
    assert.equal(settingsStore.get().webdavRemoteDir, '我的坚果云/AgyPowertoolsBackups');
    assert.equal(ui.getUiState().status.hasPassword, true);
    if (process.platform === 'win32') {
      assert.equal(existsSync(join(dir, 'webdav-vault.dat')), true, 'webdav-vault.dat MUST exist immediately after Save & Test!');
    }

    // 3. Passphrase-free backup -> uploads .json.gz and auto-opens backup list!
    ui.find(tree, 'agy-webdav-backup-btn').props.onClick();
    tree = await ui.waitUntil(t => Boolean(ui.find(t, 'agy-webdav-feedback')) && ui.getUiState().backups.length === 1 && !ui.getUiState().op && !ui.getUiState().listLoading);
    assert.equal(ui.find(tree, 'agy-webdav-feedback').props['data-tone'], 'ok');
    assert.equal(ui.getUiState().backupsOpen, true);
    assert.equal(ui.getUiState().backups.length, 1);
    assert.equal(ui.getUiState().backups[0].encrypted, false);

    // 4. Enable Master Password (real 600k PBKDF2 on Windows)
    ui.find(tree, 'agy-webdav-master-new-input').props.onChange({ target: { value: 'MasterPass!2026' } });
    ui.find(tree, 'agy-webdav-master-confirm-input').props.onChange({ target: { value: 'MasterPass!2026' } });
    ui.find(tree, 'agy-webdav-master-hint-input').props.onChange({ target: { value: 'e2e-hint' } });
    tree = await ui.render();
    const tMp = Date.now();
    await ui.find(tree, 'agy-webdav-master-enable-form').props.onSubmit({ preventDefault() {} });
    tree = await ui.waitUntil(t => Boolean(ui.find(t, 'agy-webdav-recovery-banner')) && !ui.getUiState().masterBusy);
    assert.ok(Date.now() - tMp < 4000, `masterEnable too slow: ${Date.now() - tMp}ms`);

    assert.equal(ui.find(tree, 'agy-webdav-master-enable-form'), null);
    assert.ok(ui.find(tree, 'agy-webdav-recovery-banner'));
    const recoveryKey = ui.collectText(ui.find(tree, 'agy-webdav-recovery-code')).trim();
    assert.ok(recoveryKey.length >= 32);
    assert.equal(ui.find(tree, 'agy-webdav-scope-syncAiProviders').props['data-locked'], undefined);
    assert.equal(ui.find(tree, 'agy-webdav-scope-syncAccountCredentials').props['data-locked'], undefined);

    // 5. SWITCH TABS AWAY (General -> System) AND SWITCH BACK TO WebDAV!
    // Must preserve masterPassword enabled/unlocked, recovery banner, backups list, and ZERO flash!
    ui.find(tree, 'agy-settings-cat-general').props.onClick();
    tree = await ui.render();
    assert.equal(ui.find(tree, 'agy-webdav-panel'), null);

    ui.find(tree, 'agy-settings-cat-system').props.onClick();
    tree = await ui.render();

    ui.find(tree, 'agy-settings-cat-webdav').props.onClick();
    tree = await ui.render();
    assert.ok(ui.find(tree, 'agy-webdav-panel'));
    assert.equal(ui.find(tree, 'agy-webdav-master-enable-form'), null, 'MUST NOT revert to enable form after tab switch!');
    assert.ok(ui.find(tree, 'agy-webdav-recovery-banner'), 'Recovery key banner MUST survive tab switch until dismissed!');
    assert.equal(ui.getUiState().backups.length, 1, 'Backup list MUST survive tab switch!');
    assert.equal(ui.getUiState().backupsOpen, true, 'Backup accordion open state MUST survive tab switch!');
    assert.equal(ui.find(tree, 'agy-webdav-scope-syncAiProviders').props['data-locked'], undefined);

    // 6. Enable AI providers + encrypted backup -> wait 1.1s so backup timestamp filename is unique -> uploads .enc.json.gz!
    const aiScopeLabel = ui.find(tree, 'agy-webdav-scope-syncAiProviders');
    aiScopeLabel.props.children[0].props.onChange({ target: { checked: true } });
    tree = await ui.waitUntil(() => settingsStore.get().webdavSyncAiProviders === true);
    await new Promise(r => setTimeout(r, 1100));
    ui.find(tree, 'agy-webdav-backup-btn').props.onClick();
    tree = await ui.waitUntil(t => Boolean(ui.find(t, 'agy-webdav-feedback')) && ui.getUiState().backups.length === 2 && !ui.getUiState().op && !ui.getUiState().listLoading);
    assert.equal(ui.getUiState().backups.length, 2);
    assert.equal(ui.getUiState().backups.some(b => b.encrypted), true);

    // 7. Lock session -> switch tabs -> still shows unlock box! Then unlock cleanly.
    ui.find(tree, 'agy-webdav-master-lock-btn').props.onClick();
    tree = await ui.waitUntil(t => Boolean(ui.find(t, 'agy-webdav-master-unlock-box')) && !ui.getUiState().masterBusy);
    assert.ok(ui.find(tree, 'agy-webdav-master-unlock-box'));
    ui.find(tree, 'agy-settings-cat-general').props.onClick();
    tree = await ui.render();
    ui.find(tree, 'agy-settings-cat-webdav').props.onClick();
    tree = await ui.render();
    assert.ok(ui.find(tree, 'agy-webdav-master-unlock-box'), 'Locked state MUST persist across tab switches!');

    ui.find(tree, 'agy-webdav-master-unlock-input').props.onChange({ target: { value: 'MasterPass!2026' } });
    tree = await ui.render();
    await ui.find(tree, 'agy-webdav-master-unlock-box').props.children.props.onSubmit({ preventDefault() {} });
    tree = await ui.waitUntil(t => !ui.find(t, 'agy-webdav-master-unlock-box') && !ui.getUiState().masterBusy);
    assert.equal(ui.find(tree, 'agy-webdav-master-unlock-box'), null);

    // 8. Export offline decryptor (.html)
    ui.find(tree, 'agy-webdav-export-decryptor-btn').props.onClick();
    tree = await ui.waitUntil(() => ui.getDownloaded().some(d => d.download === 'agy-powertools-offline-decryptor.html') && !ui.getUiState().masterBusy);
    assert.ok(ui.getDownloaded().some(d => d.download === 'agy-powertools-offline-decryptor.html'));

    // 9. Restore latest backup -> switch tab -> restore card persists -> confirm restore!
    ui.find(tree, 'agy-webdav-restore-latest-btn').props.onClick();
    tree = await ui.waitUntil(t => Boolean(ui.find(t, 'agy-webdav-restore-card')) && !ui.getUiState().op);
    assert.ok(ui.find(tree, 'agy-webdav-restore-card'));
    ui.find(tree, 'agy-settings-cat-general').props.onClick();
    tree = await ui.render();
    ui.find(tree, 'agy-settings-cat-webdav').props.onClick();
    tree = await ui.render();
    assert.ok(ui.find(tree, 'agy-webdav-restore-card'), 'Restore confirmation card MUST persist across tab switches!');
    await ui.find(tree, 'agy-webdav-restore-card').props.onSubmit({ preventDefault() {} });
    tree = await ui.waitUntil(t => !ui.find(t, 'agy-webdav-restore-card') && !ui.getUiState().op);
    assert.equal(ui.find(tree, 'agy-webdav-restore-card'), null);
    assert.equal(ui.find(tree, 'agy-webdav-feedback').props['data-tone'], 'ok');

    // 10. Two-click delete remote backup
    const firstFile = ui.getUiState().backups[0].fileName;
    ui.find(tree, `agy-webdav-delete-item-${firstFile}`).props.onClick();
    tree = await ui.render();
    ui.find(tree, `agy-webdav-delete-item-${firstFile}`).props.onClick();
    tree = await ui.waitUntil(() => ui.getUiState().backups.length === 1 && !ui.getUiState().op);
    assert.equal(ui.getUiState().backups.length, 1);

    // 11. Simulate FULL Antigravity cold restart BEFORE disabling master password!
    // Must preserve BOTH WebDAV password AND master password (auto-unlocked with ZERO prompts!)
    sync.stop();
    if (process.platform === 'win32') {
      const vaultPath = join(dir, 'webdav-vault.dat');
      assert.equal(existsSync(vaultPath), true, 'webdav-vault.dat MUST already exist on disk before restart!');
      const rawVault = readFileSync(vaultPath, 'utf8');
      assert.equal(rawVault.includes('app-pass-123'), false);
      assert.equal(rawVault.includes('MasterPass!2026'), false);

      const coldSettings = createSettingsStore(dir);
      const coldProviders = createAiProvidersStore(dir);
      const coldSync = createWebdavSyncCoordinator({
        dataDir: dir,
        settingsStore: coldSettings,
        aiProvidersStore: coldProviders,
        useCustomKeyring: false,
        fetcher: (url, opts) => fetch(url, opts),
        pbkdf2Iterations: 600_000
      });
      const coldUi = mountInteractiveSettings({ settingsStore: coldSettings, webdavSync: coldSync });
      let coldTree = await coldUi.render();
      coldUi.find(coldTree, 'agy-settings-cat-webdav').props.onClick();
      coldTree = await coldUi.waitUntil(
        t => !coldUi.find(t, 'agy-webdav-master-loading') &&
          !coldUi.find(t, 'agy-webdav-master-autounlocking') &&
          Boolean(coldUi.find(t, 'agy-webdav-master-lock-btn')) &&
          Boolean(coldUi.getUiState().status?.masterPassword?.unlocked) &&
          !coldUi.getUiState().status?.masterPassword?.autoUnlocking,
        35000
      );
      assert.equal(coldUi.getUiState().status.hasPassword, true, 'WebDAV password MUST survive restart!');
      assert.equal(coldUi.getUiState().status.masterPassword.enabled, true);
      assert.equal(coldUi.getUiState().status.masterPassword.unlocked, true, 'Master password MUST auto-unlock after restart!');
      assert.equal(coldUi.find(coldTree, 'agy-webdav-master-unlock-box'), null, 'Unlock box MUST NOT block user after restart!');
      assert.equal(coldUi.find(coldTree, 'agy-webdav-master-enable-form'), null, 'Enable form MUST NOT appear after restart!');

      // Clicking Backup Now immediately after cold restart uploads encrypted archive with ZERO password input!
      await new Promise(r => setTimeout(r, 1100));
      coldUi.find(coldTree, 'agy-webdav-backup-btn').props.onClick();
      coldTree = await coldUi.waitUntil(
        t => Boolean(coldUi.find(t, 'agy-webdav-feedback')) && coldUi.getUiState().backups.length >= 2 && !coldUi.getUiState().op && !coldUi.getUiState().listLoading,
        35000
      );
      assert.equal(coldUi.find(coldTree, 'agy-webdav-feedback')?.props?.['data-tone'], 'ok');
      assert.equal(coldUi.getUiState().backups.some(b => b.encrypted), true);

      // 12. Disable master password from the cold-restarted instance -> revokes AI providers sync automatically
      coldUi.find(coldTree, 'agy-webdav-master-manage-toggle').props.onClick();
      coldTree = await coldUi.render();
      coldUi.find(coldTree, 'agy-webdav-disable-pwd-input').props.onChange({ target: { value: 'MasterPass!2026' } });
      coldTree = await coldUi.render();
      const manageBody = coldUi.find(coldTree, 'agy-webdav-master-manage-body');
      const disableForm = manageBody.props.children[3];
      await disableForm.props.onSubmit({ preventDefault() {} });
      coldTree = await coldUi.waitUntil(t => Boolean(coldUi.find(t, 'agy-webdav-master-enable-form')) && !coldUi.getUiState().masterBusy);
      assert.ok(coldUi.find(coldTree, 'agy-webdav-master-enable-form'));
      assert.equal(coldSettings.get().webdavSyncAiProviders, false);
      assert.equal(FORBIDDEN_DOT_RE.test(coldUi.collectText(coldTree)), false);
      coldSync.stop();
    } else {
      // Non-Windows: still verify disable flow on primary instance
      const syncDisable = createWebdavSyncCoordinator({
        dataDir: dir,
        settingsStore,
        aiProvidersStore,
        useCustomKeyring: false,
        fetcher: (url, opts) => fetch(url, opts),
        pbkdf2Iterations: 10_000
      });
      await syncDisable.disableMasterPassword({ currentPassword: 'MasterPass!2026' });
      assert.equal(settingsStore.get().webdavSyncAiProviders, false);
      syncDisable.stop();
    }
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startNativeIntegration production wiring uses real async DPAPI keyring (never falls back to blocking CredMan)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wd-host-'));
  let hostStop = null;
  try {
    const bindings = [];
    const replies = new Map();
    const origin = 'https://127.0.0.1:54998';
    const portFile = join(dir, 'DevToolsActivePort');
    writeFileSync(portFile, '54998');
    const target = { id: 't1', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54998/devtools/page/t1' };
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ json: async () => [target] });
    try {
      const fakeClient = {
        socket: { addEventListener() {}, close() {} },
        onEvent(handler) { bindings.push(handler); },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
          if (method === 'Runtime.enable') {
            for (const h of bindings) {
              h({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin, auxData: { frameId: 'f1', isDefault: true } } } });
            }
          }
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression || '');
            if (expr.includes('const isHub=')) return { result: { value: { isHub: true, sshKind: '', sshHost: '', title: 'Antigravity' } } };
            if (expr.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
              vm.runInNewContext(expr, { __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value))) });
            }
            return { result: { value: true } };
          }
          return {};
        }
      };

      hostStop = startNativeIntegration({
        parseSessionData: () => ({}),
        dataDir: dir,
        portFile,
        wsl: false,
        onStatus() {},
        connect: async () => fakeClient,
        discover: async () => []
      });
      await hostStop.ready;

      const t0 = Date.now();
      for (const h of bindings) {
        await h({
          method: 'Runtime.bindingCalled',
          params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ id: 42, method: 'webdav.status' }) }
        });
      }
      const elapsed = Date.now() - t0;
      const reply = replies.get(42);
      assert.ok(reply, 'webdav.status must reply via real native-host CDP bridge');
      assert.ok(elapsed < 500, `native-host webdav.status took ${elapsed}ms, must be instant!`);
      if (process.platform === 'win32') {
        assert.equal(reply.keyring?.backend, 'win32-dpapi', 'Production native-host MUST use win32-dpapi, NOT blocking win32-credman!');
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    if (hostStop) await hostStop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startNativeIntegration injects initial __agyWebdavStatus and broadcasts background auto-unlock completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-wd-broadcast-'));
  let hostStop = null;
  try {
    const settings = createSettingsStore(dir);
    settings.set({ webdavEnabled: true, webdavUrl: 'https://dav.example.com/dav', webdavUsername: 'alice' });
    const bindings = [];
    const evaluated = [];
    const broadcastedStatuses = [];
    const origin = 'https://127.0.0.1:54997';
    const portFile = join(dir, 'DevToolsActivePort');
    writeFileSync(portFile, '54997');
    const target = { id: 't1', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:54997/devtools/page/t1' };
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ json: async () => [target] });

    let injectedSource = '';
    const fakeClient = {
      socket: { addEventListener() {}, close() {} },
      onEvent(handler) { bindings.push(handler); },
      async send(method, params) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
        if (method === 'Runtime.enable') {
          for (const h of bindings) {
            h({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin, auxData: { frameId: 'f1', isDefault: true } } } });
          }
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          injectedSource = String(params?.source || '');
          return { identifier: 'script' };
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression || '');
          evaluated.push(expr);
          if (expr.includes('const isHub=')) return { result: { value: { isHub: true, sshKind: '', sshHost: '', title: 'Antigravity' } } };
          if (expr.startsWith('globalThis.__agyPowertoolsSetWebdavStatus?.(')) {
            vm.runInNewContext(expr, { __agyPowertoolsSetWebdavStatus: st => broadcastedStatuses.push(JSON.parse(JSON.stringify(st))) });
          }
          return { result: { value: true } };
        }
        return {};
      }
    };

    try {
      // Seed master password into fake webdavSync or real coordinator
      const syncSeed = createWebdavSyncCoordinator({
        dataDir: dir,
        settingsStore: settings,
        fetcher: async () => new Response('', { status: 200 }),
        pbkdf2Iterations: 1000
      });
      if (process.platform === 'win32') {
        await syncSeed.enableMasterPassword({ password: 'BroadcastMaster!26', rememberInKeyring: true });
      }
      syncSeed.stop();

      hostStop = startNativeIntegration({
        parseSessionData: () => ({}),
        dataDir: dir,
        portFile,
        wsl: false,
        onStatus() {},
        connect: async () => fakeClient,
        discover: async () => []
      });
      await hostStop.ready;

      assert.ok(injectedSource.includes('globalThis.__agyWebdavStatus='), 'nativeSource must inject initial __agyWebdavStatus');
      assert.equal(injectedSource.includes('globalThis.__agyWebdavStatus=null;'), false, 'Enabled WebDAV must inject non-null initial status snapshot');

      if (process.platform === 'win32') {
        const deadline = Date.now() + 35_000;
        while (!broadcastedStatuses.some(st => st?.masterPassword?.unlocked) && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 150));
        }
        assert.equal(
          broadcastedStatuses.some(st => st?.masterPassword?.unlocked === true),
          true,
          'startNativeIntegration must broadcast unlocked WebDAV status once startup DPAPI auto-unlock completes'
        );
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    if (hostStop) await hostStop();
    rmSync(dir, { recursive: true, force: true });
  }
});
