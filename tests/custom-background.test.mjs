import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  CUSTOM_BG_BASE64_MAX_LENGTH,
  CUSTOM_BG_FITS,
  CUSTOM_BG_MAX_BYTES,
  CUSTOM_BG_POSITIONS,
  clearCustomBgImage,
  customBgDir,
  customBgFileStamp,
  customBgImagePath,
  customBgMetaPath,
  detectImageFormat,
  getCustomBgMeta,
  readCustomBgImage,
  saveCustomBgImage
} from '../lib/custom-background.mjs';
import { nativeSource } from '../lib/native-host.mjs';
import { createSettingsStore, DEFAULT_SETTINGS, exportSettingsPayload, sanitizeImportedSettings } from '../lib/settings.mjs';
import { portableSettings } from '../lib/webdav-snapshot.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const FORBIDDEN_DOT_RE = /[\u00b7\u2022\u2027\u30fb]/u;

// Valid minimal 1x1 PNG bytes
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const SAMPLE_JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 0x11)]);
const SAMPLE_WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4, 0x20), Buffer.from('WEBP'), Buffer.alloc(8, 0x30)]);
const SAMPLE_GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(12, 0x00)]);
const SAMPLE_AVIF = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypavif'), Buffer.alloc(12, 0x00)]);

function makeTempDir(prefix = 'agy-custom-bg-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

test('detectImageFormat recognizes PNG, JPEG, WebP, GIF, AVIF and rejects SVG/text/short buffers', () => {
  assert.deepEqual(detectImageFormat(SAMPLE_PNG), { mimeType: 'image/png', ext: 'png' });
  assert.deepEqual(detectImageFormat(SAMPLE_JPEG), { mimeType: 'image/jpeg', ext: 'jpg' });
  assert.deepEqual(detectImageFormat(SAMPLE_WEBP), { mimeType: 'image/webp', ext: 'webp' });
  assert.deepEqual(detectImageFormat(SAMPLE_GIF), { mimeType: 'image/gif', ext: 'gif' });
  assert.deepEqual(detectImageFormat(SAMPLE_AVIF), { mimeType: 'image/avif', ext: 'avif' });

  assert.equal(detectImageFormat(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(detectImageFormat(Buffer.from('<html><script>alert(1)</script></html>')), null);
  assert.equal(detectImageFormat(Buffer.from('short')), null);
  assert.equal(detectImageFormat(null), null);
});

test('saveCustomBgImage, readCustomBgImage, format replacement cleanup, and clearCustomBgImage work safely', () => {
  const tmp = makeTempDir();
  try {
    const empty = getCustomBgMeta(tmp.dir);
    assert.equal(empty.hasImage, false);
    assert.equal(empty.bytes, 0);
    assert.equal(customBgFileStamp(tmp.dir), '');

    // Save PNG via dataUrl with path traversal attempt in fileName
    const savedPng = saveCustomBgImage(tmp.dir, {
      dataUrl: `data:image/png;base64,${SAMPLE_PNG.toString('base64')}`,
      fileName: '../../evil/my-wallpaper\u0007.png',
      width: 1920,
      height: 1080
    });
    assert.equal(savedPng.hasImage, true);
    assert.equal(savedPng.fileName, 'background.png');
    assert.equal(savedPng.originalName, 'my-wallpaper.png');
    assert.equal(savedPng.mimeType, 'image/png');
    assert.equal(savedPng.bytes, SAMPLE_PNG.length);
    assert.equal(savedPng.width, 1920);
    assert.equal(savedPng.height, 1080);
    assert.match(savedPng.sha256, /^[a-f0-9]{64}$/);
    assert.equal(existsSync(customBgImagePath(tmp.dir, 'background.png')), true);
    const stamp1 = customBgFileStamp(tmp.dir);
    assert.ok(stamp1.startsWith('background.png:'));

    const readBack = readCustomBgImage(tmp.dir);
    assert.equal(readBack.hasImage, true);
    assert.equal(readBack.base64, SAMPLE_PNG.toString('base64'));
    assert.equal(readBack.dataUrl, `data:image/png;base64,${SAMPLE_PNG.toString('base64')}`);

    // Replace with JPEG (even if dataUrl header lied about png, magic bytes win)
    const savedJpg = saveCustomBgImage(tmp.dir, {
      dataUrl: `data:image/png;base64,${SAMPLE_JPEG.toString('base64')}`,
      fileName: 'photo.jpg',
      width: 2560,
      height: 1440
    });
    assert.equal(savedJpg.fileName, 'background.jpg');
    assert.equal(savedJpg.mimeType, 'image/jpeg');
    assert.equal(existsSync(customBgImagePath(tmp.dir, 'background.jpg')), true);
    assert.equal(existsSync(customBgImagePath(tmp.dir, 'background.png')), false);
    assert.notEqual(customBgFileStamp(tmp.dir), stamp1);

    // Reject SVG and oversized payloads
    assert.throws(() => saveCustomBgImage(tmp.dir, {
      dataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg></svg>').toString('base64')}`,
      fileName: 'bad.svg'
    }), err => err.code === 'invalid-format');

    assert.throws(() => saveCustomBgImage(tmp.dir, {
      base64: 'A'.repeat(CUSTOM_BG_BASE64_MAX_LENGTH + 64),
      fileName: 'huge.png'
    }), err => err.code === 'too-large');

    // Clear removes image + meta
    const cleared = clearCustomBgImage(tmp.dir);
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.hasImage, false);
    assert.equal(existsSync(customBgImagePath(tmp.dir, 'background.jpg')), false);
    assert.equal(existsSync(customBgMetaPath(tmp.dir)), false);
    assert.equal(getCustomBgMeta(tmp.dir).hasImage, false);
    assert.equal(customBgFileStamp(tmp.dir), '');
  } finally {
    tmp.clean();
  }
});

test('custom background refuses symlinks for directory and target files', t => {
  const tmp = makeTempDir();
  const outside = makeTempDir('agy-bg-outside-');
  try {
    // Symlinked custom-bg directory (use junction on Windows)
    symlinkSync(outside.dir, customBgDir(tmp.dir), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(getCustomBgMeta(tmp.dir).hasImage, false);
    assert.throws(() => saveCustomBgImage(tmp.dir, {
      base64: SAMPLE_PNG.toString('base64'),
      fileName: 'test.png'
    }), err => err.code === 'invalid-dir');
  } finally {
    tmp.clean();
    outside.clean();
  }

  const tmp2 = makeTempDir();
  const outsideFile = join(tmp2.dir, 'outside.png');
  try {
    mkdirSync(customBgDir(tmp2.dir), { recursive: true });
    writeFileSync(outsideFile, SAMPLE_PNG);
    try {
      symlinkSync(outsideFile, customBgImagePath(tmp2.dir, 'background.png'), 'file');
    } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM') {
        t.skip('Windows requires permission to create file symlinks');
        return;
      }
      throw error;
    }
    assert.throws(() => saveCustomBgImage(tmp2.dir, {
      base64: SAMPLE_PNG.toString('base64'),
      fileName: 'test.png'
    }), err => err.code === 'invalid-path');
  } finally {
    tmp2.clean();
  }
});

test('custom background settings validate, persist, and round-trip through export and WebDAV portability', () => {
  const tmp = makeTempDir();
  try {
    const store = createSettingsStore(tmp.dir);
    assert.equal(DEFAULT_SETTINGS.customBgEnabled, false);
    assert.equal(DEFAULT_SETTINGS.customBgOpacity, 25);
    assert.equal(DEFAULT_SETTINGS.customBgBlur, 0);
    assert.equal(DEFAULT_SETTINGS.customBgFit, 'cover');
    assert.equal(DEFAULT_SETTINGS.customBgPosition, 'center');
    assert.deepEqual([...CUSTOM_BG_FITS], ['cover', 'contain', 'fill', 'tile']);
    assert.deepEqual([...CUSTOM_BG_POSITIONS], ['center', 'top', 'bottom', 'left', 'right']);

    store.set({
      customBgEnabled: true,
      customBgOpacity: 60,
      customBgBlur: 12,
      customBgFit: 'contain',
      customBgPosition: 'top'
    });
    const reloaded = createSettingsStore(tmp.dir).get();
    assert.equal(reloaded.customBgEnabled, true);
    assert.equal(reloaded.customBgOpacity, 60);
    assert.equal(reloaded.customBgBlur, 12);
    assert.equal(reloaded.customBgFit, 'contain');
    assert.equal(reloaded.customBgPosition, 'top');

    // Invalid values rejected
    for (const bad of [
      { customBgEnabled: 'yes' },
      { customBgOpacity: 4 },
      { customBgOpacity: 101 },
      { customBgOpacity: 25.5 },
      { customBgBlur: -1 },
      { customBgBlur: 31 },
      { customBgFit: 'stretch' },
      { customBgPosition: 'middle' }
    ]) {
      assert.throws(() => store.set(bad), /设置/);
    }

    // Export / import & WebDAV portableSettings
    const exported = exportSettingsPayload(reloaded);
    assert.equal(exported.settings.customBgEnabled, true);
    assert.equal(exported.settings.customBgOpacity, 60);
    assert.equal(exported.settings.customBgBlur, 12);
    assert.equal(exported.settings.customBgFit, 'contain');
    assert.equal(exported.settings.customBgPosition, 'top');
    const imported = sanitizeImportedSettings(exported);
    assert.equal(imported.patch.customBgOpacity, 60);
    assert.equal(imported.patch.customBgFit, 'contain');

    const portable = portableSettings(reloaded, { strict: false });
    assert.equal(portable.customBgEnabled, true);
    assert.equal(portable.customBgOpacity, 60);
    assert.equal(portable.customBgBlur, 12);
    assert.equal(portable.customBgFit, 'contain');
    assert.equal(portable.customBgPosition, 'top');
  } finally {
    tmp.clean();
  }
});

test('nativeSource injects lightweight custom background metadata without embedding base64 image data', () => {
  const tmp = makeTempDir();
  try {
    saveCustomBgImage(tmp.dir, {
      base64: SAMPLE_PNG.toString('base64'),
      fileName: 'hero.png',
      width: 1280,
      height: 720
    });
    const src = nativeSource('http://127.0.0.1:41234', [], {
      dataDir: tmp.dir,
      settingsObj: { ...DEFAULT_SETTINGS, customBgEnabled: true },
      customBgRevision: 3
    });
    assert.ok(src.includes(`globalThis.__agyCustomBgMaxBytes=${CUSTOM_BG_MAX_BYTES};`));
    assert.ok(src.includes('globalThis.__agyCustomBgRevision=3;'));
    assert.ok(src.includes('"originalName":"hero.png"'));
    assert.ok(!src.includes(SAMPLE_PNG.toString('base64')));
  } finally {
    tmp.clean();
  }
});

function makeHubVm({ initialSettings = {}, customBgMeta = null, hostHandler = null, bgHostHandler = null } = {}) {
  const nodes = [];
  const attrs = new Set();
  const element = (tag = 'div') => ({
    tagName: tag.toUpperCase(),
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    classList: { contains: () => false },
    setAttribute(k) { attrs.add(k); },
    removeAttribute(k) { attrs.delete(k); },
    hasAttribute(k) { return attrs.has(k); },
    getAttribute() { return ''; },
    toggleAttribute(k, force) { if (force) attrs.add(k); else attrs.delete(k); },
    addEventListener() {},
    append(...kids) {
      this.children = this.children || [];
      for (const child of kids) {
        if (!child) continue;
        if (child.parentNode && child.parentNode.children) {
          const idx = child.parentNode.children.indexOf(child);
          if (idx >= 0) child.parentNode.children.splice(idx, 1);
        }
        child.parentNode = this;
        this.children.push(child);
      }
    },
    prepend(...kids) {
      this.children = this.children || [];
      for (const child of [...kids].reverse()) {
        if (!child) continue;
        if (child.parentNode && child.parentNode.children) {
          const idx = child.parentNode.children.indexOf(child);
          if (idx >= 0) child.parentNode.children.splice(idx, 1);
        }
        child.parentNode = this;
        this.children.unshift(child);
      }
    },
    insertBefore(child, ref) {
      if (child.parentNode && child.parentNode.children) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      this.children = this.children || [];
      const refIdx = this.children.indexOf(ref);
      child.parentNode = this;
      if (refIdx >= 0) this.children.splice(refIdx, 0, child);
      else this.children.push(child);
    },
    remove() {
      if (this.parentNode?.children) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
      this.parentNode = null;
    },
    get nextSibling() {
      if (!this.parentNode?.children) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
    }
  });
  const head = element('head');
  const body = element('body');
  const documentElement = element('html');
  const document = {
    readyState: 'complete',
    head,
    body,
    documentElement,
    createElement(tag) { const node = element(tag); nodes.push(node); return node; },
    getElementById(id) { return nodes.find(node => node.id === id && node.parentNode); },
    addEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => null
  };
  let env = null;
  let stored = { ...DEFAULT_SETTINGS, enabled: true, ...initialSettings };
  const ctx = vm.createContext({
    document,
    location: { pathname: '/' },
    AbortController,
    React: { createElement() { return {}; } },
    ReactDOM: { createRoot() {} },
    HC() {},
    __agyNativeAdapter: { wrap() {}, installPage: () => true },
    __agyDefaultSettings: DEFAULT_SETTINGS,
    __agyInitialSettings: stored,
    __agyCustomCss: '',
    __agyCustomCssTheme: 'default',
    __agyCustomCssRevision: 0,
    __agyCustomBgMeta: customBgMeta || { hasImage: false, fileName: '', originalName: '', mimeType: '', bytes: 0, width: 0, height: 0, sha256: '', updatedAt: '', path: '' },
    __agyCustomBgRevision: 0,
    __agyPanels(value) { env = value; return { dispose() {} }; },
    __agyPowertoolsBgHost(raw) {
      const req = JSON.parse(raw);
      if (bgHostHandler) {
        bgHostHandler(req, reply => queueMicrotask(() => ctx.__agyPowertoolsReceive?.(req.id, reply)));
        return;
      }
      queueMicrotask(() => ctx.__agyPowertoolsReceive?.(req.id, { hasImage: true, fileName: 'background.png', originalName: req.fileName || 'bg.png', mimeType: 'image/png', bytes: SAMPLE_PNG.length, width: req.width || 0, height: req.height || 0, sha256: 'a'.repeat(64), revision: 1 }));
    },
    __agyPowertoolsHost(raw) {
      const req = JSON.parse(raw);
      if (hostHandler) {
        hostHandler(req, reply => queueMicrotask(() => ctx.__agyPowertoolsReceive?.(req.id, reply)), () => stored, next => { stored = next; });
        return;
      }
      if (req.method === 'settings.set') stored = { ...stored, ...req.settings };
      else if (req.method === 'settings.reset') stored = { ...DEFAULT_SETTINGS };
      queueMicrotask(() => {
        if (req.method.startsWith('settings.')) ctx.__agyPowertoolsReceive?.(req.id, stored);
        else if (req.method === 'i18n.pack') ctx.__agyPowertoolsReceive?.(req.id, { pack: null, custom: [] });
        else ctx.__agyPowertoolsReceive?.(req.id, {});
      });
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {}
  });
  vm.runInContext(readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8'), ctx);
  return { ctx, document, attrs, env: () => env };
}

test('native-ui injects custom background style before custom CSS, updates on option changes, and cleans up on clear/dispose', async () => {
  const b64 = SAMPLE_PNG.toString('base64');
  const dataUrl = `data:image/png;base64,${b64}`;
  let uploadCalls = 0;
  let clearCalls = 0;
  let getImageCalls = 0;
  const hub = makeHubVm({
    initialSettings: {
      customCssEnabled: true,
      customBgEnabled: true,
      customBgOpacity: 40,
      customBgBlur: 8,
      customBgFit: 'cover',
      customBgPosition: 'top'
    },
    bgHostHandler(req, respond) {
      uploadCalls += 1;
      assert.equal(req.method, 'customBg.upload');
      respond({
        hasImage: true,
        fileName: 'background.png',
        originalName: req.fileName,
        mimeType: 'image/png',
        bytes: SAMPLE_PNG.length,
        width: 1920,
        height: 1080,
        sha256: 'b'.repeat(64),
        revision: 2
      });
    },
    hostHandler(req, respond, getStored, setStored) {
      if (req.method === 'settings.get') {
        respond(getStored());
      } else if (req.method === 'settings.set') {
        const next = { ...getStored(), ...req.settings };
        setStored(next);
        respond(next);
      } else if (req.method === 'customBg.getImage') {
        getImageCalls += 1;
        respond({
          hasImage: true,
          fileName: 'background.png',
          originalName: 'disk.png',
          mimeType: 'image/png',
          bytes: SAMPLE_PNG.length,
          sha256: 'c'.repeat(64),
          base64: b64,
          dataUrl,
          revision: 3
        });
      } else if (req.method === 'customBg.clear') {
        clearCalls += 1;
        respond({ cleared: true, hasImage: false, revision: 4 });
      } else if (req.method === 'i18n.pack') {
        respond({ pack: null, custom: [] });
      } else {
        respond({});
      }
    }
  });

  // Upload via dedicated __agyPowertoolsBgHost binding
  const env = hub.env();
  await env.uploadCustomBg({ dataUrl, fileName: 'wallpaper.png', width: 1920, height: 1080 });
  assert.equal(uploadCalls, 1);
  assert.equal(getImageCalls, 0);
  assert.equal(hub.attrs.has('data-agy-custom-bg'), true);

  const bgStyle = hub.document.getElementById('agy-powertools-custom-bg');
  const bgLayer = hub.document.getElementById('agy-powertools-bg-layer');
  assert.ok(bgStyle);
  assert.ok(bgLayer, 'fixed background DOM layer should be mounted inside body');
  assert.equal(bgLayer.parentNode, hub.document.body);
  assert.ok(bgStyle.textContent.includes('isolation:isolate!important'));
  assert.ok(bgStyle.textContent.includes('blur(8px)'));
  assert.ok(bgStyle.textContent.includes('background-position:top!important'));
  assert.ok(bgStyle.textContent.includes('background-size:cover!important'));
  assert.ok(bgStyle.textContent.includes(`url("${dataUrl}")`));

  // Update fit & blur via env.change
  await env.change({ customBgFit: 'tile', customBgBlur: 0, customBgOpacity: 80 });
  assert.ok(bgStyle.textContent.includes('background-size:auto!important'));
  assert.ok(bgStyle.textContent.includes('background-repeat:repeat!important'));
  assert.ok(bgStyle.textContent.includes('filter:none!important'));

  // Cross-window broadcast triggers lazy image reload when hash changes
  hub.ctx.__agyApplyCustomBg({ hasImage: true, fileName: 'background.png', originalName: 'disk.png', mimeType: 'image/png', bytes: SAMPLE_PNG.length, sha256: 'c'.repeat(64) }, 3);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(getImageCalls, 1);

  // Clear removes style, layer, & attribute
  await env.clearCustomBg();
  assert.equal(clearCalls, 1);
  assert.equal(hub.attrs.has('data-agy-custom-bg'), false);
  assert.equal(hub.document.getElementById('agy-powertools-custom-bg'), undefined);
  assert.equal(hub.document.getElementById('agy-powertools-bg-layer'), undefined);

  // Dispose cleans up global hook
  hub.ctx.__agyPowertools.dispose();
  assert.equal(hub.ctx.__agyApplyCustomBg, undefined);
});

function makePanelsHarness({ lang = 'zh-CN', initialOptions = {}, envOverrides = {} } = {}) {
  const findNodes = (tree, pred, out = []) => {
    if (!tree || typeof tree !== 'object') return out;
    if (Array.isArray(tree)) { for (const item of tree) findNodes(item, pred, out); return out; }
    if (pred(tree)) out.push(tree);
    if (tree.props?.children) findNodes(tree.props.children, pred, out);
    return out;
  };
  const collectText = tree => {
    if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
    if (!tree || typeof tree !== 'object') return '';
    if (Array.isArray(tree)) return tree.map(collectText).join(' ');
    return collectText(tree.props?.children);
  };
  const stateByPath = new Map();
  let curPath = '';
  let hookIdx = 0;
  const React = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } };
    },
    useState(init) {
      const key = `${curPath}#${hookIdx++}`;
      if (!stateByPath.has(key)) stateByPath.set(key, typeof init === 'function' ? init() : init);
      return [stateByPath.get(key), next => {
        stateByPath.set(key, typeof next === 'function' ? next(stateByPath.get(key)) : next);
      }];
    },
    useEffect() {},
    useMemo(fn) { return fn(); },
    useRef(init) {
      const key = `${curPath}#ref#${hookIdx++}`;
      if (!stateByPath.has(key)) stateByPath.set(key, { current: init });
      return stateByPath.get(key);
    },
    useCallback(fn) { return fn; },
    useSyncExternalStore(_sub, getSnap) { return getSnap(); },
    useId() { return 'id-1'; }
  };
  const renderNode = (node, path = 'root') => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((child, idx) => renderNode(child, `${path}[${idx}]`));
    if (typeof node.type === 'function') {
      curPath = `${path}/${node.type.name || 'fn'}`;
      hookIdx = 0;
      return renderNode(node.type(node.props || {}), curPath);
    }
    const children = node.props && Object.hasOwn(node.props, 'children')
      ? renderNode(node.props.children, `${path}.c`)
      : undefined;
    return { ...node, props: { ...(node.props || {}), ...(children !== undefined ? { children } : {}) } };
  };
  let options = { ...DEFAULT_SETTINGS, enabled: true, language: lang, ...initialOptions };
  const changes = [];
  const env = {
    t: s => s,
    options: () => options,
    defaults: DEFAULT_SETTINGS,
    subscribe: () => () => {},
    revision: () => 0,
    change: async patch => {
      changes.push(patch);
      options = { ...options, ...patch };
    },
    state: () => null,
    dashboard: () => null,
    estimates: () => [],
    capabilities: () => ({}),
    settingsError: () => '',
    customFontError: () => '',
    customFontNotice: () => '',
    customCssText: () => '',
    customCssTheme: () => 'default',
    customBgMeta: () => ({ hasImage: false, fileName: '', originalName: '', mimeType: '', bytes: 0, width: 0, height: 0 }),
    customBgMaxBytes: () => CUSTOM_BG_MAX_BYTES,
    customBgPreviewUrl: () => '',
    loadCustomBgMeta: async () => ({ hasImage: false }),
    loadCustomBgImage: async () => null,
    uploadCustomBg: async () => ({ hasImage: true }),
    clearCustomBg: async () => ({ hasImage: false }),
    accounts: () => ({ accounts: [], active: null }),
    account: () => null,
    proxyStatus: () => null,
    updateNotice: () => null,
    updateInstallState: () => null,
    version: '2.20.9',
    project: () => ({ repo: '', issues: '' }),
    fxRate: () => 7.2,
    fxRates: () => ({ CNY: 7.2 }),
    currencyMeta: () => ({ USD: { symbol: '$', decimals: 2 } }),
    platform: 'darwin',
    ...envOverrides
  };
  const doc = {
    head: { append() {} },
    body: { append() {} },
    documentElement: { classList: { contains: () => false } },
    createElement: () => ({ id: '', dataset: {}, textContent: '', style: {}, remove() {} }),
    getElementById: () => null
  };
  const ctx = vm.createContext({
    document: doc,
    window: { localStorage: { getItem: () => null, setItem() {} } },
    localStorage: { getItem: () => null, setItem() {} },
    React,
    B: ({ children, ...p }) => React.createElement('div', p, children),
    HC: ({ children, ...p }) => React.createElement('div', p, children),
    IC: ({ children, ...p }) => React.createElement('div', p, children),
    JC: ({ children, ...p }) => React.createElement('div', p, children),
    KC: ({ children, ...p }) => React.createElement('div', p, children),
    GC: ({ children, ...p }) => React.createElement('div', p, children),
    Uy: ({ children, ...p }) => React.createElement('button', p, children),
    XP: p => React.createElement('input', { type: 'checkbox', ...p }),
    UP: ({ label, description, rightElement, ...p }) => React.createElement('div', p, label, description, rightElement),
    TP: ({ children, ...p }) => React.createElement('div', p, children),
    VP: ({ children, ...p }) => React.createElement('div', p, children),
    dq: ({ name, ...p }) => React.createElement('span', { 'data-icon': name, ...p }),
    k0: ({ children, ...p }) => React.createElement('div', p, children),
    Sy: ({ children, ...p }) => React.createElement('div', p, children),
    kT: ({ children, ...p }) => React.createElement('div', p, children),
    lT: ({ children, ...p }) => React.createElement('div', p, children),
    mT: ({ children, ...p }) => React.createElement('div', p, children),
    nT: ({ children, ...p }) => React.createElement('div', p, children),
    um: ({ children, ...p }) => React.createElement('div', p, children),
    HU: ({ children, ...p }) => React.createElement('div', p, children),
    __agyToZhTw: toZhTw,
    __agyI18n: {
      t: s => s,
      uiText: (zh, en, l) => (l === 'zh-CN' ? zh : l === 'zh-TW' ? toZhTw(zh) : en)
    },
    setTimeout: () => 1,
    clearTimeout() {}
  });
  vm.runInContext(readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8'), ctx);
  const panels = ctx.__agyPanels(env);
  const render = () => renderNode(React.createElement(panels.Settings, {}));
  return { render, findNodes, collectText, changes, getOptions: () => options };
}

test('CustomBgSetting renders in General settings, exposes upload/sliders/selects, and avoids forbidden dots', async () => {
  const previewDataUrl = `data:image/png;base64,${SAMPLE_PNG.toString('base64')}`;
  let cleared = false;
  const harness = makePanelsHarness({
    lang: 'zh-CN',
    initialOptions: {
      customBgEnabled: true,
      customBgOpacity: 35,
      customBgBlur: 6,
      customBgFit: 'cover',
      customBgPosition: 'center'
    },
    envOverrides: {
      customBgMeta: () => ({
        hasImage: true,
        fileName: 'background.png',
        originalName: 'mountain.png',
        mimeType: 'image/png',
        bytes: 2 * 1024 * 1024,
        width: 1920,
        height: 1080
      }),
      customBgPreviewUrl: () => previewDataUrl,
      clearCustomBg: async () => { cleared = true; return { hasImage: false }; }
    }
  });

  const tree = harness.render();
  const row = harness.findNodes(tree, n => n.props?.['data-testid'] === 'agy-setting-row-customBg')[0];
  assert.ok(row, 'customBg settings row should render');
  const panel = harness.findNodes(tree, n => n.props?.['data-testid'] === 'agy-setting-row-customBgPanel')[0];
  assert.ok(panel, 'customBg expanded panel should render when enabled');

  const panelText = `${harness.collectText(row)} ${harness.collectText(panel)}`;
  assert.equal(FORBIDDEN_DOT_RE.test(panelText), false, `Forbidden middle dot found in UI text: ${panelText}`);
  assert.ok(panelText.includes('mountain.png'));
  assert.ok(panelText.includes('1920 × 1080'));
  assert.ok(panelText.includes('35%'));
  assert.ok(panelText.includes('6 px'));

  const opacitySlider = harness.findNodes(panel, n => n.props?.['data-testid'] === 'agy-custom-bg-opacity-slider')[0];
  assert.ok(opacitySlider);
  opacitySlider.props.onChange({ target: { value: '55' } });
  const blurSlider = harness.findNodes(panel, n => n.props?.['data-testid'] === 'agy-custom-bg-blur-slider')[0];
  assert.ok(blurSlider);
  blurSlider.props.onChange({ target: { value: '10' } });
  assert.deepEqual(JSON.parse(JSON.stringify(harness.changes)), [{ customBgOpacity: 55 }, { customBgBlur: 10 }]);

  const clearBtn = harness.findNodes(panel, n => n.props?.['data-testid'] === 'agy-custom-bg-clear-btn')[0];
  assert.ok(clearBtn);
  await clearBtn.props.onClick();
  assert.equal(cleared, true);

  // Empty state renders dropzone prompt and Upload image CTA without forbidden dots
  const emptyHarness = makePanelsHarness({
    lang: 'en',
    initialOptions: { customBgEnabled: true }
  });
  const emptyTree = emptyHarness.render();
  const emptyPrompt = emptyHarness.findNodes(emptyTree, n => n.props?.['data-testid'] === 'agy-custom-bg-upload-empty')[0];
  assert.ok(emptyPrompt, 'empty dropzone should render when no image is uploaded');
  const emptyText = emptyHarness.collectText(emptyPrompt);
  assert.equal(FORBIDDEN_DOT_RE.test(emptyText), false);
  assert.ok(emptyText.includes('Click to upload or drop an image here'));
});
