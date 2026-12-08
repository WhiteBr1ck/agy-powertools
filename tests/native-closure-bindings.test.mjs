import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { hydrateClosureBindings, nativeSource, startNativeIntegration } from '../lib/native-host.mjs';

async function waitFor(predicate, { timeoutMs = 1500, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return Boolean(predicate());
}

function makeBindingFixture({ cloneName = 'Kc', menuName = 'menuFn' } = {}) {
  const Sy = () => null;
  Sy.displayName = 'CompactTooltipBaseUi';
  const cloneFn = x => x;
  const Proto = { CascadeConfigSchema: {} };
  const resolveFn = new Function(
    cloneName,
    'Proto',
    `return function(checkpointConfig=void 0){ const x=${cloneName}(Proto.CascadeConfigSchema, checkpointConfig); return { lookupCustomModelInfo: x, customModelInfoOverride: 1 }; };`
  )(cloneFn, Proto);
  const toast234 = function () {
    return ({ autoDismissMs: m, plainTextFallback: p, primaryActionLabel: l }) =>
      b.showNotification({ primaryActionLabel: l, autoDismissMs: m, plainTextFallback: p });
  };
  const nativeMd = function c4({ markdown, disableBrowserPreview: d = false, latexFeature = true }) {
    return { plannerResponse: markdown, d, latexFeature };
  };
  const menuFn = function m(a,{onRenameClick:b}) { return { b, onRestoreClick: 1, onCreateGroup: 1 }; };
  return {
    HC: () => ({ defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1 }),
    IC: () => ({ startDragTracking: 1, tag: 'popover-trigger-element', asChild: 1 }),
    JC: function LQ({ arrowNavigable: l, matchTriggerWidth: k, collisionAvoidance: n }) {
      const y = { contentRef: {} };
      y.contentRef.current = l || k || n;
      return y;
    },
    KC: () => ({ asChild: 1, isMobile: 1, setIsOpen: 1 }),
    GC: () => ({ tooltipPlace: 1, secondaryAction: 1, tag: 'main-row-trigger' }),
    Uy: () => ({ paddingClassName: 1, computedAriaLabel: 1, asChild: 1 }),
    XP: () => ({ onCheckedChange: 1, desc: 'aria-describedby', role:"switch" }),
    UP: ({label: a}) => ({ rightElement: a, extraContent: 1, descriptionId: 1 }),
    TP: () => 'agy-card bg-transparent rounded-xl border border-border overflow-hidden divide-y divide-border',
    VP: () => ({ headerRight: 1, defaultCollapsed: 1, forceExpanded: 1 }),
    dq: ({name: a}) => ({ cls: 'google-symbols', kind: 'Icon', a }),
    k0: ({trigger: a}) => ({ triggerVisible: a, onCollapseComplete: 1, defaultExpanded: 1 }),
    Sy,
    kT: () => ({ ownsHighlight: 1, onHighlightExit: 1, onSearchQueryChange: 1 }),
    lT: () => ({ asChild: 1, openOnHover: 1, closeDelay: 1, attr: "data-no-drag" }),
    mT: () => ({ collisionBoundary: 1, pad: 1, alignOffset: 1, keepMounted: 1 }),
    nT: () => ({ highlighted: 1, selected: 1, action: 1, description: 1, managedHighlight: 1 }),
    HU: s => s.sourceTrajectoryStepInfo?.stepIndex,
    [cloneName]: cloneFn,
    resolveFn,
    segmentFn: () => ({ getStepRendererConfig: 1, hasBeenCollapsed: 1, leadingSteps: 1 }),
    [menuName]: menuFn,
    Proto,
    Wb: x => { const o = Object.create(null); o.$typeName=x.members+'oneof'; return o; },
    IJ: s => { const x = {}; x._dirtyElements=1; x._dirtyLeaves=1; x._parsed=!0; return JSON.parse(s); },
    LN: s => JSON.stringify({ version:1, singleParagraph: s, type:"root" }),
    kn: toast234,
    c4: nativeMd
  };
}

function createFakeClosureCdp({
  closureEntries,
  useFallbackAnchor = false,
  failOnBatch = -1,
  rejectOnBatch = -1,
  pageOrigin = 'https://127.0.0.1:54999',
  isTop = true,
  switchOriginBeforePublish = ''
}) {
  const objects = new Map();
  let seq = 0;
  const register = value => {
    const id = `obj-${++seq}`;
    objects.set(id, value);
    return id;
  };
  const globalThisMock = {};
  const releasedGroups = [];
  const callBatches = [];
  let currentOrigin = pageOrigin;
  let batchIndex = 0;

  const client = {
    async send(method, params = {}) {
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr.includes('globalThis.createFileRoute')) {
          if (expr.includes('location.origin===') && !expr.includes(JSON.stringify(currentOrigin))) {
            return { result: { type: 'object', subtype: 'null', value: null } };
          }
          if (!isTop && expr.includes('window===window.top')) {
            return { result: { type: 'object', subtype: 'null', value: null } };
          }
          if (useFallbackAnchor) return { result: { type: 'function', objectId: 'anchor-no-closure' } };
          return { result: { type: 'function', objectId: 'anchor-primary' } };
        }
        if (expr.includes('__reactContainer$')) {
          if (expr.includes('location.origin===') && !expr.includes(JSON.stringify(currentOrigin))) {
            return { result: { type: 'object', subtype: 'null', value: null } };
          }
          return { result: { type: 'function', objectId: 'anchor-fiber' } };
        }
        if (expr === 'Object.create(null)') {
          return { result: { type: 'object', objectId: register(Object.create(null)) } };
        }
        return { result: { value: undefined } };
      }
      if (method === 'Runtime.getProperties') {
        if (params.objectId === 'anchor-no-closure') {
          return { internalProperties: [{ name: '[[Scopes]]', value: { objectId: 'scopes-global-only' } }] };
        }
        if (params.objectId === 'anchor-primary' || params.objectId === 'anchor-fiber') {
          return { internalProperties: [{ name: '[[Scopes]]', value: { objectId: 'scopes-closure' } }] };
        }
        if (params.objectId === 'scopes-global-only') {
          return {
            result: [
              { name: '0', value: { objectId: 'scope-script', description: 'Script' } },
              { name: '1', value: { objectId: 'scope-global', description: 'Global' } }
            ]
          };
        }
        if (params.objectId === 'scopes-closure') {
          return {
            result: [
              { name: '0', value: { objectId: 'scope-small', description: 'Closure' } },
              { name: '1', value: { objectId: 'scope-main', description: 'Closure' } },
              { name: '2', value: { objectId: 'scope-script', description: 'Script' } },
              { name: '3', value: { objectId: 'scope-global', description: 'Global' } }
            ]
          };
        }
        if (params.objectId === 'scope-small') {
          return { result: [{ name: 'onlyOne', value: { type: 'function', objectId: register(() => 1) } }] };
        }
        if (params.objectId === 'scope-main') {
          return {
            result: closureEntries.map(entry => ({
              name: entry.name,
              value: entry.primitive
                ? { type: entry.type, value: entry.value }
                : {
                    type: entry.type,
                    ...(entry.subtype ? { subtype: entry.subtype } : {}),
                    objectId: register(entry.value)
                  }
            }))
          };
        }
        return { result: [] };
      }
      if (method === 'Runtime.callFunctionOn') {
        const target = objects.get(params.objectId);
        const args = (params.arguments || []).map(arg => ('objectId' in arg ? objects.get(arg.objectId) : arg.value));
        if (params.functionDeclaration.includes('JSON.parse(namesJson)')) {
          const currentBatch = batchIndex++;
          callBatches.push(JSON.parse(args[0]));
          if (currentBatch === rejectOnBatch) throw new Error('Execution context destroyed');
          if (currentBatch === failOnBatch) return { exceptionDetails: { text: 'Uncaught RangeError' } };
        }
        if (params.functionDeclaration.includes('__agyClosureEntries=this') && switchOriginBeforePublish) {
          currentOrigin = switchOriginBeforePublish;
        }
        const win = {};
        const top = isTop ? win : {};
        const fn = vm.runInNewContext(`(${params.functionDeclaration})`, {
          globalThis: globalThisMock,
          location: { origin: currentOrigin },
          window: win
        });
        win.top = top;
        const value = fn.apply(target, args);
        return { result: { type: typeof value, value } };
      }
      if (method === 'Runtime.releaseObjectGroup') {
        releasedGroups.push(params.objectGroup);
        return {};
      }
      return {};
    }
  };

  return { client, globalThisMock, releasedGroups, callBatches };
}

test('hydrateClosureBindings bridges IIFE closure functions/objects in chunks and releases its objectGroup', async () => {
  const fnA = () => 'a';
  const objB = { CascadeConfigSchema: {} };
  const proxyC = new Proxy({}, {});
  const entries = [
    { name: 'fnA', type: 'function', value: fnA },
    { name: 'objB', type: 'object', value: objB },
    { name: 'proxyC', type: 'object', subtype: 'proxy', value: proxyC },
    { name: 'arrIgnored', type: 'object', subtype: 'array', value: [1, 2, 3] },
    { name: 'numIgnored', type: 'number', primitive: true, value: 42 },
    { name: 'bad-name', type: 'function', value: () => 'bad' },
    { name: 'fnD', type: 'function', value: () => 'd' }
  ];
  const { client, globalThisMock, releasedGroups, callBatches } = createFakeClosureCdp({ closureEntries: entries });

  const count = await hydrateClosureBindings(client, { origin: 'https://127.0.0.1:54999', minScopeEntries: 5, batchSize: 2 });
  assert.equal(count, 4);
  assert.deepEqual(callBatches, [['fnA', 'objB'], ['proxyC', 'fnD']]);
  assert.equal(globalThisMock.__agyClosureEntries.fnA, fnA);
  assert.equal(globalThisMock.__agyClosureEntries.objB, objB);
  assert.equal(globalThisMock.__agyClosureEntries.proxyC, proxyC);
  assert.equal(typeof globalThisMock.__agyClosureEntries.fnD, 'function');
  assert.equal('arrIgnored' in globalThisMock.__agyClosureEntries, false);
  assert.equal('numIgnored' in globalThisMock.__agyClosureEntries, false);
  assert.equal('bad-name' in globalThisMock.__agyClosureEntries, false);
  assert.equal(releasedGroups.length, 1);
  assert.match(releasedGroups[0], /^agy-closure-/);
});

test('hydrateClosureBindings skips Global and Script scopes without touching globalThis (<= 2.38.0)', async () => {
  const releasedGroups = [];
  let callFunctionCount = 0;
  let inspectedScriptScope = false;
  const client = {
    async send(method, params = {}) {
      if (method === 'Runtime.evaluate') return { result: { type: 'function', objectId: 'fn-global' } };
      if (method === 'Runtime.getProperties') {
        if (params.objectId === 'fn-global') {
          assert.equal(params.ownProperties, true, 'anchor inspection should use ownProperties: true');
          return { internalProperties: [{ name: '[[Scopes]]', value: { objectId: 'scopes-classic' } }] };
        }
        if (params.objectId === 'scopes-classic') {
          return {
            result: [
              { name: '0', value: { objectId: 'sc-script', description: 'Script' } },
              { name: '1', value: { objectId: 'sc-global', description: 'Global' } }
            ]
          };
        }
        if (params.objectId === 'sc-script') inspectedScriptScope = true;
        return { result: [] };
      }
      if (method === 'Runtime.callFunctionOn') {
        callFunctionCount += 1;
        return {};
      }
      if (method === 'Runtime.releaseObjectGroup') {
        releasedGroups.push(params.objectGroup);
        return {};
      }
      return {};
    }
  };

  const count = await hydrateClosureBindings(client, { minScopeEntries: 5 });
  assert.equal(count, 0);
  assert.equal(inspectedScriptScope, false, 'classic top-level Script scope must be skipped');
  assert.equal(callFunctionCount, 0);
  assert.equal(releasedGroups.length, 1);
});

test('hydrateClosureBindings enforces origin and top-frame guard before reading and publishing', async () => {
  const entries = Array.from({ length: 6 }, (_, i) => ({ name: `sym${i}`, type: 'function', value: () => i }));

  // Cross-origin before reading
  const cross = createFakeClosureCdp({ closureEntries: entries, pageOrigin: 'https://accounts.example.com' });
  assert.equal(await hydrateClosureBindings(cross.client, { origin: 'https://127.0.0.1:54999', minScopeEntries: 5 }), 0);
  assert.equal(cross.globalThisMock.__agyClosureEntries, undefined);

  // Mid-flight navigation to another origin before publish
  const navigated = createFakeClosureCdp({
    closureEntries: entries,
    pageOrigin: 'https://127.0.0.1:54999',
    switchOriginBeforePublish: 'https://accounts.example.com'
  });
  assert.equal(await hydrateClosureBindings(navigated.client, { origin: 'https://127.0.0.1:54999', minScopeEntries: 5 }), 0);
  assert.equal(navigated.globalThisMock.__agyClosureEntries, undefined);
  assert.equal(navigated.releasedGroups.length, 1);
});

test('hydrateClosureBindings falls back to React Fiber anchor when createFileRoute lacks a large closure', async () => {
  const entries = Array.from({ length: 6 }, (_, i) => ({
    name: `sym${i}`,
    type: 'function',
    value: () => i
  }));
  const { client, globalThisMock, releasedGroups } = createFakeClosureCdp({
    closureEntries: entries,
    useFallbackAnchor: true
  });

  const count = await hydrateClosureBindings(client, { minScopeEntries: 5, batchSize: 10 });
  assert.equal(count, 6);
  assert.equal(Object.keys(globalThisMock.__agyClosureEntries).length, 6);
  assert.equal(releasedGroups.length, 1);
});

test('hydrateClosureBindings never publishes a partial map when a chunk fails or throws and still releases objectGroup', async () => {
  const entries = Array.from({ length: 6 }, (_, i) => ({
    name: `sym${i}`,
    type: 'function',
    value: () => i
  }));
  for (const mode of [{ failOnBatch: 1 }, { rejectOnBatch: 1 }]) {
    const { client, globalThisMock, releasedGroups } = createFakeClosureCdp({
      closureEntries: entries,
      ...mode
    });
    const count = await hydrateClosureBindings(client, { minScopeEntries: 5, batchSize: 2 });
    assert.equal(count, 0);
    assert.equal(globalThisMock.__agyClosureEntries, undefined);
    assert.equal(releasedGroups.length, 1);
  }
});

test('hydrateClosureBindings releases objectGroup even when Runtime.evaluate times out', async () => {
  const releasedGroups = [];
  const client = {
    async send(method, params = {}) {
      if (method === 'Runtime.evaluate') throw new Error('Runtime.evaluate 超时');
      if (method === 'Runtime.releaseObjectGroup') {
        releasedGroups.push(params.objectGroup);
        return {};
      }
      return {};
    }
  };
  assert.equal(await hydrateClosureBindings(client), 0);
  assert.equal(releasedGroups.length, 1);
});

test('native-bindings resolves Antigravity 2.39.0 closure bindings even when minified names collide with window globals', () => {
  const bindingsSource = readFileSync(new URL('../lib/native-bindings.js', import.meta.url), 'utf8');
  // Simulate closure symbols colliding with built-in window globals ("find" and "open").
  const fixture = makeBindingFixture({ cloneName: 'open', menuName: 'find' });
  const browserOpen = () => 'browser-open';
  const browserFind = () => 'browser-find';
  const ctx = vm.createContext({
    React: {},
    createFileRoute: () => opts => opts,
    open: browserOpen,
    find: browserFind,
    __agyClosureEntries: Object.assign(Object.create(null), fixture)
  });
  vm.runInContext(bindingsSource, ctx);
  const resolved = ctx.__agyResolveNativeBindings(['nonExistentSymbolFromMainJs']);

  assert.equal(resolved.bindings.HC, fixture.HC);
  assert.equal(resolved.bindings.Sy, fixture.Sy);
  assert.equal(resolved.bindings.I, fixture.Proto);
  assert.equal(resolved.bindings.tc, fixture.open, 'closure clone helper must win over window.open collision');
  assert.equal(resolved.bindings.menu, fixture.find, 'closure menu builder must win over window.find collision');
  assert.equal(resolved.names.menu, 'find');
  assert.equal(resolved.bindings.Wb, fixture.Wb);
  assert.equal(resolved.bindings.IJ, fixture.IJ);
  assert.equal(resolved.bindings.LN, fixture.LN);
  assert.equal(resolved.bindings.um, fixture.kn);
  assert.equal(resolved.bindings.markdown, fixture.c4);
});

test('native-bindings falls back to declaredNames lexical eval when closure entries are absent or incomplete', () => {
  const bindingsSource = readFileSync(new URL('../lib/native-bindings.js', import.meta.url), 'utf8');
  const fixture = makeBindingFixture();

  // Case 1: <= 2.38.0 (no __agyClosureEntries at all)
  const ctxClassic = vm.createContext({
    React: {},
    createFileRoute: () => opts => opts,
    __fixture: fixture
  });
  const decls = Object.keys(fixture).map(key => `const ${key} = __fixture.${key};`).join('\n');
  vm.runInContext(`${decls}\n${bindingsSource}`, ctxClassic);
  const classicResolved = ctxClassic.__agyResolveNativeBindings(Object.keys(fixture));
  assert.equal(classicResolved.bindings.HC, fixture.HC);
  assert.equal(classicResolved.bindings.tc, fixture.Kc);

  // Case 2: partial/unrelated closure present, full bindings live in top-level lexical scope
  const ctxPartial = vm.createContext({
    React: {},
    createFileRoute: () => opts => opts,
    __fixture: fixture,
    __agyClosureEntries: Object.assign(Object.create(null), { unrelatedHelper: () => 1 })
  });
  vm.runInContext(`${decls}\n${bindingsSource}`, ctxPartial);
  const partialResolved = ctxPartial.__agyResolveNativeBindings(Object.keys(fixture));
  assert.equal(partialResolved.bindings.HC, fixture.HC);
  assert.equal(partialResolved.bindings.I, fixture.Proto);
});

test('nativeSource cleans up __agyClosureEntries on both boot and skipped-boot paths and supports requireClosureHydration', () => {
  const origin = 'https://127.0.0.1:54321';
  const source = nativeSource(origin, []);
  assert.doesNotThrow(() => new vm.Script(source));
  assert.match(source, /finally\{delete globalThis\.__agyClosureEntries;delete globalThis\.__agyNativeBootPending;\}/);
  assert.match(source, /else if\(location\.origin==="https:\/\/127\.0\.0\.1:54321" && window===window\.top && !globalThis\.__agyNativeBootPending\)\{delete globalThis\.__agyClosureEntries;\}/);

  const gated = nativeSource(origin, [], { requireClosureHydration: true });
  assert.doesNotThrow(() => new vm.Script(gated));
  assert.match(gated, /!globalThis\.__agyNativeBootPending && globalThis\.__agyClosureEntries\)/);
});

test('startNativeIntegration hydrates closure bindings on attach, gates onNewDocument, and recovers on Page.loadEventFired even during active poll', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-closure-integration-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  writeFileSync(portFile, '54998\n');
  const origin = 'https://127.0.0.1:54998';
  const target = {
    id: 'hub-closure',
    type: 'page',
    url: origin,
    title: 'Antigravity',
    webSocketDebuggerUrl: 'ws://127.0.0.1:54998/devtools/page/hub-closure'
  };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));

  let receiveEvent;
  let hydratedBeforeInject = 0;
  let injectedCount = 0;
  let hydratedNow = false;
  let needsRestore = false;
  let newDocSource = '';
  let releaseHoldPoll = null;
  let holdNextRestoreCheck = false;

  const host = startNativeIntegration({
    dataDir,
    portFile,
    wsl: false,
    parseSessionData: () => ({}),
    onStatus() {},
    discover: async () => ['ta'],
    connect: async () => ({
      socket: { addEventListener() {}, close() {} },
      onEvent(fn) { receiveEvent = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          newDocSource = String(params.source || '');
          return { identifier: 's1' };
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params.expression || '');
          if (expr.includes('const isHub=')) {
            return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.39.0', isHub: true, sshKind: '', sshHost: '', title: 'Antigravity' } } };
          }
          if (expr.includes('globalThis.createFileRoute') && !expr.includes('__agyBundleHash')) {
            return { result: { type: 'function', objectId: 'fn-anchor' } };
          }
          if (expr === 'Object.create(null)') {
            return { result: { type: 'object', objectId: 'tmp-map' } };
          }
          if (expr.includes('globalThis.__agyResolveNativeBindings(')) {
            injectedCount += 1;
            if (hydratedNow) hydratedBeforeInject += 1;
            hydratedNow = false;
            needsRestore = false;
            return { result: { value: true } };
          }
          if (expr.includes('__agyPowertoolsPending')) {
            if (holdNextRestoreCheck) {
              holdNextRestoreCheck = false;
              await new Promise(resolve => { releaseHoldPoll = resolve; });
            }
            return { result: { value: { restore: needsRestore, cssReady: true, cssRev: 0, cssActive: false } } };
          }
        }
        if (method === 'Runtime.getProperties') {
          if (params.objectId === 'fn-anchor') {
            return { internalProperties: [{ name: '[[Scopes]]', value: { objectId: 'sc-list' } }] };
          }
          if (params.objectId === 'sc-list') {
            return { result: [{ name: '0', value: { objectId: 'sc-main', description: 'Closure' } }] };
          }
          if (params.objectId === 'sc-main') {
            return {
              result: Array.from({ length: 60 }, (_, i) => ({
                name: `c${i}`,
                value: { type: 'function', objectId: `v-${i}` }
              }))
            };
          }
        }
        if (method === 'Runtime.callFunctionOn') {
          if (String(params.functionDeclaration || '').includes('globalThis.__agyClosureEntries=this')) {
            hydratedNow = true;
            return { result: { type: 'boolean', value: true } };
          }
          return { result: { type: 'undefined' } };
        }
        return {};
      }
    })
  });
  t.after(async () => {
    releaseHoldPoll?.();
    await host();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await host.ready;
  assert.equal(injectedCount, 1);
  assert.equal(hydratedBeforeInject, 1, 'initial attach must hydrate closure before evaluating nativeSource');
  assert.match(newDocSource, /&& globalThis\.__agyClosureEntries\)/, 'closure-mode onNewDocument script must wait for hydration instead of racing boot');

  // Simulate Page.loadEventFired arriving while another poll() is already in flight.
  holdNextRestoreCheck = true;
  const inflightPoll = host.check();
  await waitFor(() => typeof releaseHoldPoll === 'function');
  needsRestore = true;
  receiveEvent({ method: 'Page.loadEventFired' });
  await new Promise(resolve => setTimeout(resolve, 180));
  releaseHoldPoll();
  await inflightPoll;

  const recovered = await waitFor(() => injectedCount >= 2);
  assert.equal(recovered, true, 'queued Page.loadEventFired recovery must run after active poll finishes');
  assert.equal(hydratedBeforeInject, 2, 'recovery injection must hydrate closure before evaluating nativeSource');
});
