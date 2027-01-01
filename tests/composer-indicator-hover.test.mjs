import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { DEFAULT_SETTINGS, createSettingsStore, exportSettingsPayload, sanitizeImportedSettings } from '../lib/settings.mjs';
import { portableSettings } from '../lib/webdav-snapshot.mjs';
import { getLocalePack, SUPPORTED_LANGUAGES } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';
import * as accountHelpers from '../lib/account-helpers.mjs';

const uiSource = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
const panelsSource = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
const i18nSource = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');
const FORBIDDEN_DOTS = /[\u00b7\u2022\u2027\u30fb]/u;

function createFakeClock() {
  let now = 1_800_000_000_000;
  let nextId = 1;
  const timers = new Map();
  const intervals = new Map();
  const setTimeoutFn = (fn, ms = 0) => {
    const id = nextId++;
    timers.set(id, { id, fn, at: now + Math.max(0, Number(ms) || 0), ms: Math.max(0, Number(ms) || 0) });
    return id;
  };
  const clearTimeoutFn = id => { timers.delete(id); };
  const setIntervalFn = (fn, ms = 0) => {
    const id = nextId++;
    intervals.set(id, { id, fn, ms });
    return id;
  };
  const clearIntervalFn = id => { intervals.delete(id); };
  const advance = deltaMs => {
    const target = now + deltaMs;
    while (true) {
      let earliest = null;
      for (const entry of timers.values()) {
        if (entry.at <= target && (!earliest || entry.at < earliest.at || (entry.at === earliest.at && entry.id < earliest.id))) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      now = earliest.at;
      earliest.fn();
    }
    now = target;
  };
  return {
    now: () => now,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    setInterval: setIntervalFn,
    clearInterval: clearIntervalFn,
    pendingTimerCount: () => timers.size,
    pendingTimers: () => [...timers.values()],
    advance
  };
}

function createStatefulRenderer() {
  const slots = new Map();
  let currentSlot = null;

  const ensureSlot = key => {
    if (!slots.has(key)) slots.set(key, { states: [], effects: [], stateIdx: 0, effectIdx: 0 });
    return slots.get(key);
  };

  const hooks = {
    useState(init) {
      const slot = currentSlot;
      const i = slot.stateIdx++;
      if (!(i in slot.states)) slot.states[i] = typeof init === 'function' ? init() : init;
      return [slot.states[i], next => {
        slot.states[i] = typeof next === 'function' ? next(slot.states[i]) : next;
      }];
    },
    useRef(init) {
      const [ref] = hooks.useState(() => ({ current: init }));
      return ref;
    },
    useEffect(fn, deps) {
      const slot = currentSlot;
      const i = slot.effectIdx++;
      const prev = slot.effects[i];
      const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev.deps)
        || deps.length !== prev.deps.length
        || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
      if (changed) {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        const cleanup = fn();
        slot.effects[i] = { deps: Array.isArray(deps) ? [...deps] : null, cleanup: typeof cleanup === 'function' ? cleanup : null };
      }
    }
  };

  const renderElement = (slotKey, el) => {
    const slot = ensureSlot(slotKey);
    slot.stateIdx = 0;
    slot.effectIdx = 0;
    const prev = currentSlot;
    currentSlot = slot;
    try {
      return el.type({ ...(el.props || {}), children: el.children });
    } finally {
      currentSlot = prev;
    }
  };

  const unmountSlot = slotKey => {
    const slot = slots.get(slotKey);
    if (!slot) return;
    for (const eff of slot.effects) {
      if (typeof eff?.cleanup === 'function') eff.cleanup();
    }
    slots.delete(slotKey);
  };

  return { hooks, renderElement, unmountSlot };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  findAll(node.children, pred, out);
  return out;
}

function findById(node, id) {
  return findAll(node, n => n.props?.['data-testid'] === id)[0] || null;
}

function findPopoverFor(tree, triggerTestId, hcType) {
  return findAll(tree, n => n.type === hcType && Boolean(findById(n, triggerTestId)))[0] || null;
}

function createNativeUiHarness({ initialSettings = {}, quotaWindow = 'auto' } = {}) {
  const clock = createFakeClock();
  const renderer = createStatefulRenderer();
  const windowListeners = new Map();
  const renderedByKind = new Map();
  let capturedEnv = null;

  const makeEl = (tag, attrs = {}) => {
    const el = {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      dataset: { ...(attrs.dataset || {}) },
      style: { setProperty() {}, removeProperty() {} },
      className: attrs.className || '',
      textContent: attrs.textContent || '',
      children: [],
      childNodes: [],
      parentElement: null,
      isConnected: true,
      attributes: { ...(attrs.attributes || {}) },
      getAttribute(name) { return this.attributes[name] ?? null; },
      setAttribute(name, val) { this.attributes[name] = String(val); },
      removeAttribute(name) { delete this.attributes[name]; },
      toggleAttribute(name, force) {
        const next = force === undefined ? !(name in this.attributes) : Boolean(force);
        if (next) this.attributes[name] = '';
        else delete this.attributes[name];
        return next;
      },
      append(...nodes) {
        for (const n of nodes) if (n && typeof n === 'object') this.appendChild(n);
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      addEventListener() {},
      removeEventListener() {},
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        this.childNodes.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentElement = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) {
          this.children.splice(idx, 0, child);
          this.childNodes.splice(idx, 0, child);
        } else {
          this.children.push(child);
          this.childNodes.push(child);
        }
        return child;
      },
      remove() {
        this.isConnected = false;
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter(c => c !== this);
          this.parentElement.childNodes = this.parentElement.childNodes.filter(c => c !== this);
        }
      },
      matches(sel) {
        if (sel === '.surface-composer-card') return this.className.includes('surface-composer-card');
        return false;
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (cur.matches?.(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        if (sel === '.agy-composer-footer > div:first-child > div:last-child') return null;
        if (sel === '.agy-composer-footer > div:first-child') return this === subCard ? subLeft : null;
        return this.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const hits = [];
        const walk = node => {
          for (const c of node.children || []) {
            if (sel === '[data-testid="model-selector-trigger"]' && c.attributes?.['data-testid'] === 'model-selector-trigger') hits.push(c);
            if (sel === '[data-testid="agy-subagent-composer-footer"]' && c.attributes?.['data-testid'] === 'agy-subagent-composer-footer') hits.push(c);
            walk(c);
          }
        };
        walk(this);
        return hits;
      },
      get nextSibling() {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
      }
    };
    return el;
  };

  const composerCard = makeEl('div', { className: 'surface-composer-card' });
  const flexRow = makeEl('div', { className: 'agy-composer-footer' });
  const modelTrigger = makeEl('button', { attributes: { 'data-testid': 'model-selector-trigger' }, textContent: 'Gemini 4 Pro' });
  flexRow.appendChild(modelTrigger);
  composerCard.appendChild(flexRow);

  const subCard = makeEl('div', { className: 'surface-composer-card' });
  subCard.cid = 'sub-851';
  const subFooter = makeEl('div', { className: 'agy-composer-footer' });
  const subLeft = makeEl('div');
  subFooter.appendChild(subLeft);
  subCard.appendChild(subFooter);

  const body = makeEl('body');
  body.appendChild(composerCard);
  body.appendChild(subCard);
  const head = makeEl('head');
  const documentElement = makeEl('html');
  const document = {
    readyState: 'complete',
    title: 'Antigravity',
    head,
    body,
    documentElement,
    createElement: tag => makeEl(tag),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    querySelector: sel => {
      if (sel === '[data-testid="model-selector-trigger"]') return modelTrigger;
      return null;
    },
    querySelectorAll: sel => {
      if (sel === '[data-testid="model-selector-trigger"]') return [modelTrigger];
      if (sel === '.surface-composer-card') return [composerCard, subCard];
      return [];
    }
  };

  let curSettings = {
    enabled: true,
    language: 'zh-CN',
    contextRing: true,
    speedStats: true,
    composerIndicatorTone: 'semantic',
    composerIndicatorCompact: false,
    composerIndicatorHover: false,
    composerQuota: true,
    composerQuotaWindow: quotaWindow,
    multiAccount: true,
    subagentTelemetry: true,
    ...initialSettings
  };

  const activeAccount = {
    id: 'acc-1',
    email: 'dev@example.com',
    hasCredential: true,
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.72, resetTimeMs: Date.now() + 3600_000 },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.45, resetTimeMs: Date.now() + 3 * 86400_000 }
        ]
      }
    ]
  };

  const makeState = (convId = 'conv-851') => ({
    conversationId: convId,
    stateRev: 1,
    settings: { ...curSettings },
    contextWindow: { usedPercent: 64, usedTokens: 64000, maxTokens: 100000, categories: [] },
    telemetry: { turnCount: 2, stepCount: 4, totalTokens: 68000, latestTps: 72.5, tps: 72.5, requestCount: 2, errorCount: 0, toolCount: 2 },
    progress: { status: 'complete', tasks: [] },
    turns: [],
    requests: []
  });

  const h = (type, props, ...children) => ({ type, props: props || {}, children });
  const wrapTag = name => (props => ({ type: name, props, children: props.children }));
  const HC = wrapTag('HC');
  const IC = wrapTag('IC');
  const JC = wrapTag('JC');
  const KC = wrapTag('KC');
  const Uy = wrapTag('Uy');

  const win = {
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of [...(windowListeners.get(type) || [])]) fn({ type });
    }
  };

  const ctx = vm.createContext({
    console,
    Date: Object.assign(function FakeDate(...args) {
      return args.length ? new Date(...args) : new Date(clock.now());
    }, { now: () => clock.now(), parse: Date.parse, UTC: Date.UTC }),
    Math,
    Number,
    String,
    Boolean,
    Array,
    Map,
    Set,
    WeakMap,
    Object,
    JSON,
    Promise,
    Error,
    RegExp,
    Symbol,
    URL,
    AbortController,
    queueMicrotask,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    window: win,
    location: { pathname: '/c/conv-851', origin: 'https://antigravity.local' },
    navigator: { clipboard: { writeText: async () => {} } },
    document,
    getComputedStyle: el => ({ display: el === flexRow ? 'flex' : 'block', visibility: 'visible', opacity: '1' }),
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    React: {
      createElement: h,
      Fragment: 'Fragment',
      useState: renderer.hooks.useState,
      useRef: renderer.hooks.useRef,
      useEffect: renderer.hooks.useEffect,
      useLayoutEffect: renderer.hooks.useEffect,
      useMemo: fn => fn(),
      useCallback: fn => fn,
      useSyncExternalStore: (_, getSnap) => getSnap()
    },
    ReactDOM: {
      createRoot(mountEl) {
        return {
          render(element) {
            const kind = mountEl.dataset?.agyPowertoolsRoot || 'unknown';
            renderedByKind.set(kind, element);
          },
          unmount() {}
        };
      }
    },
    HC,
    IC,
    JC,
    KC,
    GC: wrapTag('GC'),
    Uy,
    XP: wrapTag('XP'),
    UP: wrapTag('UP'),
    TP: wrapTag('TP'),
    VP: wrapTag('VP'),
    dq: wrapTag('dq'),
    k0: wrapTag('k0'),
    Sy: wrapTag('Sy'),
    um: () => null,
    __agyInitialSettings: { ...curSettings },
    __agyNativeAdapter: {
      wrap: el => el,
      installPage: () => true,
      conversationId: () => 'conv-851',
      composerCascadeId: el => el?.cid || '',
      subagents: () => [{ id: 'sub-851', parentId: 'conv-851', title: 'Worker', status: 'running', stepCount: 2 }],
      overview: () => ({ cascadeId: 'conv-851' }),
      capabilities: () => ({ id: activeAccount.id, email: activeAccount.email }),
      service: () => ({
        retrieveUserQuotaSummary: async () => ({
          response: { groups: activeAccount.groups }
        })
      }),
      subscribeStore: () => () => {},
      dispose() {}
    },
    __agyDashboard: {
      modelDisplayName: id => String(id || '')
    },
    __agyAccounts: accountHelpers,
    __agyPanels: value => {
      capturedEnv = value;
      return {
        Page: () => null,
        Sidebar: () => null,
        AccountSwitcher: () => null,
        dispose() {}
      };
    }
  });
  ctx.globalThis = ctx;

  ctx.__agyPowertoolsHost = raw => {
    const req = JSON.parse(raw);
    queueMicrotask(() => {
      if (req.method === 'settings.get') ctx.__agyPowertoolsReceive(req.id, { ...curSettings });
      else if (req.method === 'settings.set') {
        curSettings = { ...curSettings, ...req.settings };
        ctx.__agyPowertoolsReceive(req.id, { ...curSettings });
      } else if (req.method === 'state') {
        ctx.__agyPowertoolsReceive(req.id, makeState(req.conversationId || 'conv-851'));
      } else if (req.method === 'accounts.list' || req.method === 'accounts.syncActive') {
        ctx.__agyPowertoolsReceive(req.id, { activeId: activeAccount.id, accounts: [activeAccount], confirmedQuotaEmail: activeAccount.email, canRecordQuota: true });
      } else if (req.method === 'subagents.stats') {
        ctx.__agyPowertoolsReceive(req.id, {
          items: {
            'sub-851': {
              conversationId: 'sub-851',
              modelName: 'Gemini 4 Flash',
              shortModel: 'Flash',
              contextWindow: { usedPercent: 52, usedTokens: 52000, maxTokens: 100000, categories: [] },
              telemetry: { totalTokens: 52000, tps: 66, latestTps: 66, requestCount: 1, errorCount: 0, toolCount: 1 }
            }
          }
        });
      } else {
        ctx.__agyPowertoolsReceive(req.id, {});
      }
    });
  };

  vm.runInContext(uiSource, ctx);

  return {
    ctx,
    HC,
    clock,
    renderer,
    win,
    windowListeners,
    renderedByKind,
    async flushMicrotasks(rounds = 20) {
      for (let i = 0; i < rounds; i++) await Promise.resolve();
      clock.advance(10);
      for (let i = 0; i < rounds; i++) await Promise.resolve();
    },
    async changeSettings(patch) {
      curSettings = { ...curSettings, ...patch };
      await capturedEnv.change(patch);
      await this.flushMicrotasks();
    },
    renderRing(slotKey = 'ring', overrideProps = null) {
      const el = renderedByKind.get('ring');
      assert.ok(el, 'NativeEntry ring element must be mounted');
      const target = overrideProps ? { ...el, props: { ...el.props, ...overrideProps } } : el;
      return renderer.renderElement(slotKey, target);
    },
    renderSubagent(slotKey = 'subagent-composer') {
      const el = renderedByKind.get('subagent-composer');
      assert.ok(el, 'SubagentComposerEntry element must be mounted');
      return renderer.renderElement(slotKey, el);
    },
    findPopover(tree, triggerTestId) {
      return findPopoverFor(tree, triggerTestId, HC);
    },
    dispose() {
      renderer.unmountSlot('ring');
      renderer.unmountSlot('subagent-composer');
      ctx.__agyPowertools?.dispose?.();
    }
  };
}

function createPanelsHarness(initialOptions = {}, { onChange = () => {} } = {}) {
  const h = (type, props, ...children) => ({ type, props: props || {}, children });
  const states = new Map();
  let curSlot = 'root';
  let stateIdx = 0;
  const ctx = vm.createContext({
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Map,
    Set,
    Object,
    JSON,
    Promise,
    Error,
    RegExp,
    Date,
    setTimeout,
    clearTimeout,
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      nodeType: 9,
      head: { append() {}, appendChild() {} },
      createElement: () => ({ style: {}, dataset: {}, remove() {} }),
      createTreeWalker: () => ({ nextNode: () => null }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      body: { appendChild() {}, append() {} }
    },
    React: {
      createElement: h,
      Fragment: 'Fragment',
      useState(init) {
        const key = `${curSlot}:${stateIdx++}`;
        if (!states.has(key)) states.set(key, typeof init === 'function' ? init() : init);
        return [states.get(key), next => { states.set(key, typeof next === 'function' ? next(states.get(key)) : next); }];
      },
      useEffect() {},
      useRef: v => ({ current: v }),
      useMemo: fn => fn(),
      useCallback: fn => fn,
      useSyncExternalStore: (_, getSnap) => getSnap()
    },
    __agyToZhTw: toZhTw,
    UP: ({ label, description, rightElement, extraContent, ...rest }) => h('div', rest, label, description, rightElement, extraContent),
    XP: props => h('input', { type: 'checkbox', ...props }),
    TP: ({ children, ...rest }) => h('div', rest, children),
    VP: ({ children, ...rest }) => h('div', rest, children),
    Uy: ({ children, ...rest }) => h('button', rest, children),
    dq: ({ name, ...rest }) => h('span', { 'data-icon': name, ...rest }),
    HC: ({ children, ...rest }) => h('div', rest, children),
    IC: ({ children }) => children,
    JC: ({ children, ...rest }) => h('div', rest, children),
    KC: ({ children }) => children,
    GC: ({ children, ...rest }) => h('div', rest, children),
    k0: ({ children, ...rest }) => h('div', rest, children),
    Sy: ({ children }) => children,
    kT: ({ children, ...rest }) => h('div', rest, children),
    lT: ({ children }) => children,
    mT: ({ children, ...rest }) => h('div', rest, children),
    nT: ({ children, ...rest }) => h('button', rest, children)
  });
  ctx.globalThis = ctx;
  vm.runInContext(i18nSource, ctx);
  vm.runInContext(panelsSource, ctx);

  let opts = { ...DEFAULT_SETTINGS, enabled: true, contextRing: true, speedStats: true, composerQuota: true, ...initialOptions };
  const env = {
    options: () => opts,
    defaults: DEFAULT_SETTINGS,
    version: '2.21.0-beta.38',
    platform: 'win32',
    change: async patch => { opts = { ...opts, ...patch }; onChange(patch); },
    t: s => ctx.__agyI18n.t(s, opts.language),
    uiText: (zh, en) => ctx.__agyI18n.uiText(zh, en, opts.language),
    request: async () => ({}),
    subscribe: () => () => {},
    revision: () => 0,
    settingsError: () => '',
    onChange: () => () => {},
    state: () => null,
    currentState: () => null,
    dashboard: () => null,
    loadDashboard: async () => null,
    accounts: () => [],
    account: () => null,
    accountFetchedAt: () => null,
    codexQuota: () => null,
    companionQuotas: () => [],
    quotaHistory: () => ({}),
    quotaSnapshots: () => ({}),
    quotaCycles: () => null,
    quotaCycleRevision: () => '',
    quotaCycleEpoch: () => 0,
    fxRate: () => 7,
    fxRates: () => ({ CNY: 7 }),
    updateNotice: () => null,
    updateInstallState: () => null,
    proxyStatus: () => null,
    macDirectLauncher: () => null,
    windowsDirectLauncher: () => null,
    beamPreview: () => false,
    sidebarBeamPreview: () => false,
    quotaTone: () => '',
    subagents: () => [],
    requestedTab: () => 'settings',
    consumeRequestedTab: () => 'settings',
    consumeExpandUpdateNotes: () => false,
    consumeScrollToAbout: () => false,
    loginSession: () => ({ active: false, authUrl: '', mode: 'none', canSwitchToAuthCode: false }),
    canTransferAccounts: () => false,
    adapter: { wrap: el => el },
    bindings: {
      UP: ctx.UP, XP: ctx.XP, TP: ctx.TP, VP: ctx.VP, Uy: ctx.Uy, dq: ctx.dq,
      HC: ctx.HC, IC: ctx.IC, JC: ctx.JC, KC: ctx.KC, GC: ctx.GC, k0: ctx.k0,
      Sy: ctx.Sy, kT: ctx.kT, lT: ctx.lT, mT: ctx.mT, nT: ctx.nT
    }
  };

  const panels = ctx.__agyPanels(env);
  const expand = (node, prefix = 'n') => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((c, idx) => expand(c, `${prefix}.${idx}`));
    if (typeof node.type === 'function') {
      const prevSlot = curSlot;
      const prevIdx = stateIdx;
      curSlot = `${prefix}:${node.type.name || 'anon'}`;
      stateIdx = 0;
      try {
        const out = node.type({ ...(node.props || {}), children: node.children });
        return expand(out, `${prefix}.r`);
      } finally {
        curSlot = prevSlot;
        stateIdx = prevIdx;
      }
    }
    return { ...node, children: (Array.isArray(node.children) ? node.children : [node.children]).map((c, i) => expand(c, `${prefix}.${i}`)) };
  };

  return {
    renderSettings() {
      const pageEl = h(panels.Page, { initialTab: 'settings' });
      return expand(pageEl, 'settings');
    },
    setOptions(patch) { opts = { ...opts, ...patch }; }
  };
}

test('Issue #851: composerIndicatorHover defaults false, validates boolean, persists, and stays portable across export/import and WebDAV', () => {
  assert.equal(DEFAULT_SETTINGS.composerIndicatorHover, false);

  const dir = mkdtempSync(join(tmpdir(), 'agy-hover-settings-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().composerIndicatorHover, false);

    store.set({ composerIndicatorHover: true });
    assert.equal(store.get().composerIndicatorHover, true);

    const reopened = createSettingsStore(dir);
    assert.equal(reopened.get().composerIndicatorHover, true);

    for (const invalid of ['true', 'yes', 1, 0, null]) {
      assert.throws(() => store.set({ composerIndicatorHover: invalid }), /设置/);
    }

    const exported = exportSettingsPayload({ ...DEFAULT_SETTINGS, composerIndicatorHover: true });
    assert.equal(exported.settings.composerIndicatorHover, true);
    const imported = sanitizeImportedSettings(exported);
    assert.equal(imported.patch.composerIndicatorHover, true);
    assert.equal(imported.skippedKeys.includes('composerIndicatorHover'), false);

    const badImport = sanitizeImportedSettings({
      ...exported,
      settings: { compact: true, composerIndicatorHover: 'yes' }
    });
    assert.equal(badImport.patch.composerIndicatorHover, undefined);
    assert.ok(badImport.skippedKeys.includes('composerIndicatorHover'));

    const portableOn = portableSettings({ composerIndicatorHover: true }, { strict: true });
    assert.equal(portableOn.composerIndicatorHover, true);
    const portableOff = portableSettings({ composerIndicatorHover: false }, { strict: true });
    assert.equal(portableOff.composerIndicatorHover, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #851: composerIndicatorHover setting labels localize across all 13 supported languages without forbidden middle dots', () => {
  const labels = [
    ['悬停展开详情', '懸停展開詳情', 'Hover to expand details'],
    [
      '默认关闭。鼠标悬停在输入框底栏的上下文环、速度统计与额度环上短暂停留后自动展开详情，移开后自动收起；点击仍可固定或切换。',
      '預設關閉。滑鼠懸停在輸入框底欄的上下文環、速度統計與額度環上短暫停留後自動展開詳情，移開後自動收起；點選仍可固定或切換。',
      'Off by default. Hover briefly over composer footer context, speed, and quota indicators to open details automatically and close on leave; click still pins or toggles.'
    ]
  ];
  const document = { nodeType: 9, createTreeWalker: () => ({ nextNode: () => null }), querySelectorAll: () => [] };
  const context = vm.createContext({ document, NodeFilter: { SHOW_TEXT: 4 }, __agyToZhTw: toZhTw, MutationObserver: class { observe() {} disconnect() {} } });
  vm.runInContext(i18nSource, context);
  assert.equal(SUPPORTED_LANGUAGES.length, 13);
  for (const language of SUPPORTED_LANGUAGES) {
    const pack = context.__agyLocalePack = getLocalePack(language);
    for (const [zh, tw, en] of labels) {
      const translated = context.__agyI18n.uiText(zh, en, language);
      const expected = ({ 'zh-CN': zh, 'zh-TW': tw, en })[language] ?? pack?.uiEntries?.[en];
      assert.ok(expected?.trim(), `${language}: missing translation for ${en}`);
      if (pack) assert.notEqual(expected, en, `${language}: must be localized for ${en}`);
      assert.equal(translated, expected, `${language}: uiText mismatch`);
      assert.doesNotMatch(translated, FORBIDDEN_DOTS, `${language}: forbidden middle dot`);
    }
  }
});

test('Issue #851: Powertools settings panel renders composerIndicatorHover toggle, supports toggle/search, and hides when all footer indicators are off', () => {
  const changes = [];
  const harness = createPanelsHarness({ language: 'zh-CN', composerIndicatorHover: false }, { onChange: p => changes.push(p) });

  let tree = harness.renderSettings();
  findById(tree, 'agy-settings-cat-features').props.onClick();
  tree = harness.renderSettings();

  const indRow = findById(tree, 'agy-setting-row-composerIndicatorTone');
  assert.ok(indRow, 'composerIndicatorTone card must exist');
  const hoverToggle = findById(indRow, 'agy-setting-composerIndicatorHover');
  assert.ok(hoverToggle, 'composerIndicatorHover toggle must render inside composerIndicatorTone card');
  assert.equal(hoverToggle.props.checked, false);

  hoverToggle.props.onCheckedChange(true);
  assert.deepEqual({ ...changes.at(-1) }, { composerIndicatorHover: true });

  // Bilingual cross-category search discovers composerIndicatorHover
  findById(tree, 'agy-settings-cat-general').props.onClick();
  tree = harness.renderSettings();
  for (const query of ['悬停', 'hover', 'composerIndicatorHover']) {
    findById(tree, 'agy-settings-search').props.onChange({ target: { value: query } });
    tree = harness.renderSettings();
    assert.ok(findById(tree, 'agy-setting-composerIndicatorHover'), `Search "${query}" must find composerIndicatorHover`);
  }

  // Hidden cleanly when all three parent indicators are off
  const hidden = createPanelsHarness({
    language: 'zh-CN',
    contextRing: false,
    speedStats: false,
    composerQuota: false
  });
  let hiddenTree = hidden.renderSettings();
  findById(hiddenTree, 'agy-settings-cat-features').props.onClick();
  hiddenTree = hidden.renderSettings();
  assert.equal(findById(hiddenTree, 'agy-setting-composerIndicatorHover'), null);
});

test('Issue #851: when composerIndicatorHover is false (default), composer indicator popovers stay uncontrolled with zero hover handlers', async () => {
  const h = createNativeUiHarness({ initialSettings: { composerIndicatorHover: false } });
  try {
    await h.flushMicrotasks();
    const baselineBlur = h.windowListeners.get('blur')?.size || 0;
    const tree = h.renderRing();
    for (const [triggerId, popupId] of [
      ['agy-context-ring-trigger', 'agy-context-popup'],
      ['agy-speed-stats-trigger', 'agy-stats-popup'],
      ['agy-composer-quota-trigger', 'agy-composer-quota-popover']
    ]) {
      const hc = h.findPopover(tree, triggerId);
      const trigger = findById(tree, triggerId);
      const popup = findById(tree, popupId);
      assert.ok(hc && trigger && popup, `${triggerId} and ${popupId} must render`);
      assert.equal(hc.props.open, undefined, `${triggerId} HC must stay uncontrolled when setting is off`);
      assert.equal(hc.props.onOpenChange, undefined);
      assert.equal(trigger.props.onMouseEnter, undefined);
      assert.equal(trigger.props.onMouseLeave, undefined);
      assert.equal(trigger.props.onClick, undefined);
      assert.equal(popup.props.onMouseEnter, undefined);
      assert.equal(popup.props.onMouseLeave, undefined);
    }
    assert.equal(h.windowListeners.get('blur')?.size || 0, baselineBlur, 'no extra blur listener when hover-expand is off');
  } finally {
    h.dispose();
  }
});

test('Issue #851: hover debounce (~150ms) prevents flicker, moving into popover keeps it open, and leaving closes after ~200ms', async () => {
  const h = createNativeUiHarness({ initialSettings: { composerIndicatorHover: true, composerQuotaWindow: 'both' } });
  try {
    await h.flushMicrotasks();
    let tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false);
    assert.equal(h.findPopover(tree, 'agy-speed-stats-trigger').props.open, false);
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, false);

    // 1. Brief hover (<150ms) cancels without opening (no flicker)
    findById(tree, 'agy-context-ring-trigger').props.onMouseEnter();
    h.clock.advance(100);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false);
    findById(tree, 'agy-context-ring-trigger').props.onMouseLeave();
    h.clock.advance(300);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false, 'brief fly-by must not open popover');

    // 2. Sustained hover (150ms) opens context popover
    findById(tree, 'agy-context-ring-trigger').props.onMouseEnter();
    h.clock.advance(149);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false);
    h.clock.advance(1);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true, 'popover opens after 150ms hover');

    // 3. Moving mouse from trigger into popover within 200ms keeps it open indefinitely
    findById(tree, 'agy-context-ring-trigger').props.onMouseLeave();
    h.clock.advance(120);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true, 'grace window keeps popover open while moving cursor');
    findById(tree, 'agy-context-popup').props.onMouseEnter();
    h.clock.advance(2000);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true, 'popover stays open while cursor is inside popover');

    // 4. Leaving popover and returning to trigger within 200ms keeps it open
    findById(tree, 'agy-context-popup').props.onMouseLeave();
    h.clock.advance(100);
    findById(tree, 'agy-context-ring-trigger').props.onMouseEnter();
    h.clock.advance(500);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true);

    // 5. Leaving both trigger and popover closes after ~200ms
    findById(tree, 'agy-context-ring-trigger').props.onMouseLeave();
    h.clock.advance(199);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true);
    h.clock.advance(1);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false, 'popover closes 200ms after leaving both');

    // 6. Works identically on dual-ring quota trigger too
    findById(tree, 'agy-composer-quota-trigger').props.onMouseEnter();
    h.clock.advance(150);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, true, 'dual-ring quota popover opens on hover');
    findById(tree, 'agy-composer-quota-trigger').props.onMouseLeave();
    findById(tree, 'agy-composer-quota-popover').props.onMouseEnter();
    h.clock.advance(500);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, true);
    findById(tree, 'agy-composer-quota-popover').props.onMouseLeave();
    h.clock.advance(200);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, false);
  } finally {
    h.dispose();
  }
});

test('Issue #851: smooth switching between adjacent indicators, click-to-pin/toggle, keyboard/Escape, and touch suppression', async () => {
  const h = createNativeUiHarness({ initialSettings: { composerIndicatorHover: true } });
  try {
    await h.flushMicrotasks();
    let tree = h.renderRing();

    // 1. Open context via hover, then move directly to adjacent speed trigger -> switches immediately without gap
    findById(tree, 'agy-context-ring-trigger').props.onMouseEnter();
    h.clock.advance(150);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true);

    findById(tree, 'agy-context-ring-trigger').props.onMouseLeave();
    findById(tree, 'agy-speed-stats-trigger').props.onMouseEnter();
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false);
    assert.equal(h.findPopover(tree, 'agy-speed-stats-trigger').props.open, true, 'adjacent indicator opens immediately on smooth switch');

    // A stale onOpenChange(false) from the previously open context popover must NOT close speed
    h.findPopover(tree, 'agy-context-ring-trigger').props.onOpenChange(false, { reason: 'outside-press' });
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-speed-stats-trigger').props.open, true);

    // 2. Clicking a hover-opened trigger pins it (order A: trigger.onClick before HC.onOpenChange(false))
    let cancelled = false;
    findById(tree, 'agy-speed-stats-trigger').props.onPointerDown({ pointerType: 'mouse' });
    findById(tree, 'agy-speed-stats-trigger').props.onClick();
    h.findPopover(tree, 'agy-speed-stats-trigger').props.onOpenChange(false, { reason: 'trigger-press', cancel() { cancelled = true; } });
    await h.flushMicrotasks();
    tree = h.renderRing();
    assert.equal(cancelled, true, 'clicking hover-opened trigger cancels popover close to pin it');
    assert.equal(h.findPopover(tree, 'agy-speed-stats-trigger').props.open, true);

    // Moving mouse away and hovering an adjacent indicator must NOT close or hijack a click-pinned popover
    findById(tree, 'agy-speed-stats-trigger').props.onMouseLeave();
    findById(tree, 'agy-composer-quota-trigger').props.onMouseEnter();
    h.clock.advance(500);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-speed-stats-trigger').props.open, true, 'pinned popover stays open on leave');
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, false, 'hovering neighbor does not hijack pinned popover');
    findById(tree, 'agy-composer-quota-trigger').props.onMouseLeave();

    // Clicking the pinned trigger again closes & unpins it, and suppresses instant hover-reopen until leave
    findById(tree, 'agy-speed-stats-trigger').props.onMouseEnter();
    findById(tree, 'agy-speed-stats-trigger').props.onPointerDown({ pointerType: 'mouse' });
    findById(tree, 'agy-speed-stats-trigger').props.onClick();
    h.findPopover(tree, 'agy-speed-stats-trigger').props.onOpenChange(false, { reason: 'trigger-press' });
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-speed-stats-trigger').props.open, false, 'second click toggles pinned popover closed');
    h.clock.advance(300);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-speed-stats-trigger').props.open, false, 'stays closed while cursor remains parked after click-close');
    findById(tree, 'agy-speed-stats-trigger').props.onMouseLeave();

    // 3. Clicking a hover-opened trigger pins it (order B: HC.onOpenChange(false) before trigger.onClick)
    findById(tree, 'agy-composer-quota-trigger').props.onMouseEnter();
    h.clock.advance(150);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, true);
    let cancelledB = false;
    findById(tree, 'agy-composer-quota-trigger').props.onPointerDown({ pointerType: 'mouse' });
    h.findPopover(tree, 'agy-composer-quota-trigger').props.onOpenChange(false, { reason: 'trigger-press', cancel() { cancelledB = true; } });
    findById(tree, 'agy-composer-quota-trigger').props.onClick();
    await h.flushMicrotasks();
    tree = h.renderRing();
    assert.equal(cancelledB, true);
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, true);

    // Pressing Escape closes even a pinned popover
    h.findPopover(tree, 'agy-composer-quota-trigger').props.onOpenChange(false, { reason: 'escape-key' });
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, false, 'Escape closes pinned popover');
    findById(tree, 'agy-composer-quota-trigger').props.onMouseLeave();

    // 4. Keyboard Enter opens & pins without hover; Escape closes
    findById(tree, 'agy-context-ring-trigger').props.onKeyDown({ key: 'Enter' });
    h.findPopover(tree, 'agy-context-ring-trigger').props.onOpenChange(true, { reason: 'trigger-press' });
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true);
    h.clock.advance(500);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true, 'keyboard-opened popover stays pinned');
    h.findPopover(tree, 'agy-context-ring-trigger').props.onOpenChange(false, { reason: 'escape-key' });
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false);

    // 5. Touch pointerdown suppresses synthetic mouseenter hover-open
    findById(tree, 'agy-context-ring-trigger').props.onPointerDown({ pointerType: 'touch' });
    findById(tree, 'agy-context-ring-trigger').props.onMouseEnter();
    h.clock.advance(200);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false, 'touch tap must not trigger hover open');
    findById(tree, 'agy-context-ring-trigger').props.onMouseLeave();
  } finally {
    h.dispose();
  }
});

test('Issue #851: zero leaks on toggle-off, unmount, window blur, and conversation switch', async () => {
  const h = createNativeUiHarness({ initialSettings: { composerIndicatorHover: true } });
  try {
    await h.flushMicrotasks();
    const baselineBlur = h.windowListeners.get('blur')?.size || 0;
    let tree = h.renderRing();
    const baselineTimers = h.clock.pendingTimerCount();
    assert.equal(h.windowListeners.get('blur')?.size || 0, baselineBlur + 1, 'blur listener registered once while enabled');

    // 1. Window blur closes unpinned hover-opened popover cleanly
    findById(tree, 'agy-context-ring-trigger').props.onMouseEnter();
    h.clock.advance(150);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true);
    h.win.dispatchEvent('blur');
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false, 'window blur closes unpinned hover popover');

    // 2. Conversation switch resets open state & cancels pending timers
    findById(tree, 'agy-speed-stats-trigger').props.onMouseEnter();
    h.clock.advance(150);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-speed-stats-trigger').props.open, true);
    const el = h.renderedByKind.get('ring');
    tree = h.renderRing('ring', { data: { ...el.props.data, conversationId: 'conv-852' } });
    tree = h.renderRing('ring', { data: { ...el.props.data, conversationId: 'conv-852' } });
    assert.equal(h.findPopover(tree, 'agy-speed-stats-trigger').props.open, false, 'switching conversations resets open popover');

    // 3. Toggling composerIndicatorHover OFF cancels pending hover timers and removes blur listener
    findById(tree, 'agy-context-ring-trigger').props.onMouseEnter();
    assert.equal(h.clock.pendingTimerCount(), baselineTimers + 1, 'open debounce timer is pending');
    await h.changeSettings({ composerIndicatorHover: false });
    tree = h.renderRing();
    assert.equal(h.clock.pendingTimerCount(), baselineTimers, 'toggling setting off clears pending hover timer');
    assert.equal(h.windowListeners.get('blur')?.size || 0, baselineBlur, 'toggling setting off removes blur listener');
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, undefined, 'reverts HC to uncontrolled');

    // 4. Re-enabling, scheduling a timer, and unmounting cleans up all timers and listeners cleanly
    await h.changeSettings({ composerIndicatorHover: true });
    tree = h.renderRing();
    assert.equal(h.windowListeners.get('blur')?.size || 0, baselineBlur + 1);
    findById(tree, 'agy-context-ring-trigger').props.onMouseEnter();
    assert.equal(h.clock.pendingTimerCount(), baselineTimers + 1);
    h.renderer.unmountSlot('ring');
    assert.equal(h.clock.pendingTimerCount(), baselineTimers, 'unmount clears pending hover timers');
    assert.equal(h.windowListeners.get('blur')?.size || 0, baselineBlur, 'unmount removes blur listener');
  } finally {
    h.dispose();
  }
});

test('Issue #851: fast click cancels open debounce, KC close works, popover-to-neighbor switch works in both orders, and subagent composer indicators support hover-expand', async () => {
  const h = createNativeUiHarness({ initialSettings: { composerIndicatorHover: true } });
  try {
    await h.flushMicrotasks();
    let tree = h.renderRing();

    // 1. Fast click (<150ms after mouseenter) opens & pins immediately and cancels pending hover debounce
    findById(tree, 'agy-context-ring-trigger').props.onMouseEnter();
    h.clock.advance(40);
    findById(tree, 'agy-context-ring-trigger').props.onPointerDown({ pointerType: 'mouse' });
    h.findPopover(tree, 'agy-context-ring-trigger').props.onOpenChange(true, { reason: 'trigger-press' });
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true);
    findById(tree, 'agy-context-ring-trigger').props.onMouseLeave();
    h.clock.advance(500);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, true, 'fast-clicked popover stays pinned after mouse leaves');
    h.findPopover(tree, 'agy-context-ring-trigger').props.onOpenChange(false, { reason: 'close-press' });
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false, 'KC close closes pinned popover');

    // 2. KC close on hover-opened quota popover closes immediately
    findById(tree, 'agy-composer-quota-trigger').props.onMouseEnter();
    h.clock.advance(150);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, true);
    findById(tree, 'agy-composer-quota-trigger').props.onMouseLeave();
    findById(tree, 'agy-composer-quota-popover').props.onMouseEnter();
    h.findPopover(tree, 'agy-composer-quota-trigger').props.onOpenChange(false, { reason: 'close-press' });
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, false);

    // 3. Moving from open popover A directly onto adjacent trigger B (even if trigger B enter fires before popover A leave)
    findById(tree, 'agy-context-ring-trigger').props.onMouseEnter();
    h.clock.advance(150);
    tree = h.renderRing();
    findById(tree, 'agy-context-ring-trigger').props.onMouseLeave();
    findById(tree, 'agy-context-popup').props.onMouseEnter();
    findById(tree, 'agy-speed-stats-trigger').props.onMouseEnter();
    findById(tree, 'agy-context-popup').props.onMouseLeave();
    h.clock.advance(300);
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-context-ring-trigger').props.open, false);
    assert.equal(h.findPopover(tree, 'agy-speed-stats-trigger').props.open, true, 'old popover leave must not close newly hovered neighbor');

    // 4. Hiding an active indicator (composerQuota: false while open) resets state cleanly
    findById(tree, 'agy-speed-stats-trigger').props.onMouseLeave();
    findById(tree, 'agy-composer-quota-trigger').props.onMouseEnter();
    tree = h.renderRing();
    assert.equal(h.findPopover(tree, 'agy-composer-quota-trigger').props.open, true);
    await h.changeSettings({ composerQuota: false });
    tree = h.renderRing();
    assert.equal(findById(tree, 'agy-composer-quota-trigger'), null);

    // 5. SubagentComposerEntry indicators also hover-expand and suppress redundant speed tooltip while open
    let subTree = h.renderSubagent();
    const subSpeedBefore = findById(subTree, 'agy-subagent-speed-stats-trigger');
    assert.ok(subSpeedBefore.props['data-pt-tip'], 'subagent speed trigger keeps tooltip while closed');
    subSpeedBefore.props.onMouseEnter();
    h.clock.advance(150);
    subTree = h.renderSubagent();
    assert.equal(h.findPopover(subTree, 'agy-subagent-speed-stats-trigger').props.open, true);
    assert.equal(findById(subTree, 'agy-subagent-speed-stats-trigger').props['data-pt-tip'], undefined, 'redundant tooltip suppressed while hover popover is open');
    findById(subTree, 'agy-subagent-speed-stats-trigger').props.onMouseLeave();
    h.clock.advance(200);
    subTree = h.renderSubagent();
    assert.equal(h.findPopover(subTree, 'agy-subagent-speed-stats-trigger').props.open, false);
    assert.ok(findById(subTree, 'agy-subagent-speed-stats-trigger').props['data-pt-tip'], 'tooltip restored after hover popover closes');
  } finally {
    h.dispose();
  }
});
