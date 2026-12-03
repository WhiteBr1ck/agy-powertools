import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import {
  createTopBarUnifiedTabs,
  readNativeSidePanelTabs
} from '../lib/native-topbar-tabs.mjs';
import { nativeSource } from '../lib/native-host.mjs';

function createMockTopbarDom({ maximized = true, docked = false, url = 'http://localhost/c/conv_a' } = {}) {
  const sheetAttrs = [];
  if (maximized) sheetAttrs.push('data-side-panel-maximized="true"');
  if (docked) sheetAttrs.push('data-side-panel-docked="true"');
  return new JSDOM(`<!doctype html><html><head></head><body>
    <div class="agy-sheet" ${sheetAttrs.join(' ')}>
      <div data-testid="aux-pane-split">
        <div id="main-pane">
          <div data-main-content-header="true">
            <div>
              <div>
                <nav aria-label="Breadcrumb">
                  <ol>
                    <li><a data-testid="breadcrumb-segment" aria-label="Project: DemoRepo">DemoRepo</a></li>
                    <li><span data-testid="breadcrumb-segment" aria-label="Conversation: Main Chat">Main Chat</span></li>
                  </ol>
                </nav>
              </div>
              <div>
                <button data-testid="titlebar-more-actions"></button>
                <button data-testid="toggle-overview-panel"></button>
              </div>
            </div>
          </div>
          <div data-main-content-body="true">
            <div data-testid="overview-panel-host">
              <button data-testid="overview-panel-row-files">Files</button>
            </div>
            <button data-testid="changed-files-card-review">Review</button>
          </div>
        </div>
        <div data-split-sash="true"></div>
        <div id="aux-pane">
          <div data-side-panel-strip="true" data-active-tab-id="browser_1">
            <div class="flex items-center">
              <div class="agy-aux-tab bg-secondary text-foreground">
                <button type="button" data-tab-id="browser_1" title="Google"><img src="https://example.com/icon.png" /><span>Google</span></button>
                <button type="button" aria-label="Close Google">x</button>
              </div>
              <div class="agy-aux-tab">
                <button type="button" data-tab-id="file_2" title="README.md"><span>README.md</span></button>
                <button type="button" aria-label="Close README.md">x</button>
              </div>
            </div>
            <button type="button" data-testid="side-panel-new-tab-button">+</button>
            <div data-testid="side-panel-drag-spacer"></div>
          </div>
          <div data-side-panel-body="true"></div>
        </div>
      </div>
      <button type="button" data-testid="toggle-aux-sidebar"></button>
      <button type="button" data-testid="toggle-maximize-pane"></button>
    </div>
  </body></html>`, { url });
}

test('maximized mode renders native .agy-aux-tab conversation slot, switches in-place without flashing, and syncs overview breakpoint', () => {
  const dom = createMockTopbarDom({ maximized: true });
  const origAbort = globalThis.AbortController;
  const origRaf = dom.window.requestAnimationFrame;
  globalThis.AbortController = dom.window.AbortController;
  dom.window.requestAnimationFrame = fn => { fn(); return 1; };
  try {
    const doc = dom.window.document;
    const sheet = doc.querySelector('.agy-sheet');
    const strip = doc.querySelector('[data-side-panel-strip]');
    const spBody = doc.querySelector('[data-side-panel-body]');
    const toggleAux = doc.querySelector('[data-testid="toggle-aux-sidebar"]');
    let auxClicks = 0;
    toggleAux.addEventListener('click', () => { auxClicks += 1; });

    let bpUpdates = [];
    const mockCtx = {
      cascadeId: 'casc-main',
      breakpoint: 'small',
      measuredFor: 'casc-main',
      setBreakpoint: (bp, id) => {
        bpUpdates.push({ bp, id });
        mockCtx.breakpoint = bp;
      }
    };
    const ovHost = doc.querySelector('[data-testid="overview-panel-host"]');
    ovHost.getBoundingClientRect = () => ({ width: 1552, height: 820 });
    ovHost.__reactFiber$test = {
      return: { dependencies: { firstContext: { memoizedValue: mockCtx, next: null } } }
    };
    Object.defineProperty(dom.window, 'innerWidth', { value: 1600, configurable: true });

    const ctrl = createTopBarUnifiedTabs(doc, { enabled: true });
    assert.equal(doc.documentElement.getAttribute('data-agy-unified-topbar'), 'maximized');

    const convSlot = strip.querySelector('[data-agy-topbar-conv-slot]');
    assert.ok(convSlot);
    assert.equal(convSlot.classList.contains('agy-aux-tab'), true);
    assert.equal(doc.querySelectorAll('.agy-utab-chevron, .agy-utab-sep, .agy-utab-kbd').length, 0);
    assert.deepEqual(readNativeSidePanelTabs(strip).map(t => t.id), ['browser_1', 'file_2']);

    // Click main conversation tab -> enters main-chat in-place without toggling aux sidebar
    const convBtn = convSlot.querySelector('[data-testid="agy-topbar-conversation-tab"]');
    convBtn.click();
    assert.equal(auxClicks, 0);
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    assert.equal(spBody.classList.contains('agy-utab-body-hidden'), true);
    assert.equal(convSlot.classList.contains('bg-secondary'), true);
    assert.deepEqual(bpUpdates, [{ bp: 'large', id: 'casc-main' }]);

    // Background tab close keeps main-chat
    strip.querySelectorAll('.agy-aux-tab:not([data-agy-topbar-conv-slot])')[1].remove();
    ctrl.sync();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');

    // Programmatic new tab open exits main-chat
    const newTab = doc.createElement('div');
    newTab.className = 'agy-aux-tab';
    newTab.innerHTML = '<button type="button" data-tab-id="artifact_3" title="Plan"><span>Plan</span></button>';
    strip.firstElementChild.nextElementSibling.appendChild(newTab);
    strip.setAttribute('data-active-tab-id', 'artifact_3');
    ctrl.sync();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);
    assert.equal(spBody.classList.contains('agy-utab-body-hidden'), false);

    // Clicking already-active overview/review launcher while in main-chat exits main-chat
    convBtn.click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    doc.querySelector('[data-testid="overview-panel-row-files"]').click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);

    convBtn.click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    doc.querySelector('[data-testid="changed-files-card-review"]').click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);

    // Unmaximizing cleans up main-chat
    convBtn.click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    sheet.removeAttribute('data-side-panel-maximized');
    ctrl.sync();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);

    ctrl.dispose();
    assert.equal(doc.documentElement.getAttribute('data-agy-unified-topbar'), null);
  } finally {
    dom.window.requestAnimationFrame = origRaf;
    globalThis.AbortController = origAbort;
  }
});

test('non-maximized conversation mode mirrors native .agy-aux-tab side-panel tabs without shortcuts or chevrons', () => {
  const dom = createMockTopbarDom({ maximized: false, docked: false });
  const origAbort = globalThis.AbortController;
  globalThis.AbortController = dom.window.AbortController;
  try {
    const doc = dom.window.document;
    const ctrl = createTopBarUnifiedTabs(doc, { enabled: true });
    assert.equal(doc.documentElement.getAttribute('data-agy-unified-topbar'), 'conversation');
    const slot = doc.querySelector('[data-testid="agy-topbar-side-tabs"]');
    assert.ok(slot);
    assert.equal(slot.querySelectorAll('.agy-aux-tab').length, 2);
    assert.ok(slot.querySelector('[data-testid="agy-topbar-new-tab"]'));
    assert.equal(doc.querySelectorAll('.agy-utab-chevron, .agy-utab-sep').length, 0);
    ctrl.dispose();
  } finally {
    globalThis.AbortController = origAbort;
  }
});

test('nativeSource compiles cleanly into browser IIFE bundle with unified topbar tabs included', () => {
  const src = nativeSource('https://127.0.0.1:62837', [], { settingsObj: { enabled: true, topBarUnifiedTabs: false } });
  assert.doesNotThrow(() => new vm.Script(src, { filename: 'native-bundle-pr2.js' }));
  assert.ok(src.includes('createTopBarUnifiedTabs'));
  assert.ok(readFileSync('lib/native-panels.js', 'utf8').includes('topBarUnifiedTabs'));
});

test('syncBodyHiddenClass is idempotent and does not trigger a MutationObserver rAF loop', async () => {
  const dom = createMockTopbarDom({ maximized: true });
  const origAbort = globalThis.AbortController;
  const origObserver = globalThis.MutationObserver;
  const origRaf = dom.window.requestAnimationFrame;
  const origCancelRaf = dom.window.cancelAnimationFrame;
  globalThis.AbortController = dom.window.AbortController;
  globalThis.MutationObserver = dom.window.MutationObserver;

  let rafCount = 0;
  dom.window.requestAnimationFrame = fn => {
    rafCount += 1;
    return setTimeout(fn, 0);
  };
  dom.window.cancelAnimationFrame = id => clearTimeout(id);

  try {
    const doc = dom.window.document;
    const spBody = doc.querySelector('[data-side-panel-body]');
    spBody.className = 'flex-1';

    let enabled = false;
    const ctrl = createTopBarUnifiedTabs(doc, { enabled: () => enabled });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(rafCount <= 2, true, `expected cleanup path not to loop, got ${rafCount} rAFs`);

    rafCount = 0;
    enabled = true;
    ctrl.sync();
    doc.querySelector('[data-testid="agy-topbar-conversation-tab"]').click();
    await new Promise(r => setTimeout(r, 60));
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    assert.equal(spBody.classList.contains('agy-utab-body-hidden'), true);
    assert.equal(rafCount <= 3, true, `expected main-chat path not to loop, got ${rafCount} rAFs`);

    ctrl.dispose();
  } finally {
    dom.window.requestAnimationFrame = origRaf;
    dom.window.cancelAnimationFrame = origCancelRaf;
    globalThis.MutationObserver = origObserver;
    globalThis.AbortController = origAbort;
  }
});

test('syncOverviewBreakpoint preserves pinned medium breakpoint in narrow main-chat windows', () => {
  const dom = createMockTopbarDom({ maximized: true });
  const origAbort = globalThis.AbortController;
  const origRaf = dom.window.requestAnimationFrame;
  globalThis.AbortController = dom.window.AbortController;
  dom.window.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const doc = dom.window.document;
    const bpUpdates = [];
    const mockCtx = {
      cascadeId: 'casc-narrow',
      breakpoint: 'medium',
      measuredFor: 'casc-narrow',
      presentation: 'docked',
      setBreakpoint: (bp, id) => {
        bpUpdates.push({ bp, id });
        mockCtx.breakpoint = bp;
      }
    };
    const ovHost = doc.querySelector('[data-testid="overview-panel-host"]');
    ovHost.getBoundingClientRect = () => ({ width: 960, height: 800 });
    ovHost.__reactFiber$test = {
      return: { dependencies: { firstContext: { memoizedValue: mockCtx, next: null } } }
    };
    Object.defineProperty(dom.window, 'innerWidth', { value: 1000, configurable: true });

    let pinned = true;
    const ctrl = createTopBarUnifiedTabs(doc, { enabled: true, pinOverview: () => pinned });
    const convBtn = doc.querySelector('[data-testid="agy-topbar-conversation-tab"]');

    convBtn.click();
    assert.equal(mockCtx.breakpoint, 'medium');
    assert.deepEqual(bpUpdates, []);

    // Without pin, narrow window reverts to 'small'
    pinned = false;
    ctrl.sync();
    assert.equal(mockCtx.breakpoint, 'small');
    ctrl.dispose();

    // Without opts.pinOverview, data-agy-pin-overview attribute fallback promotes 'small' -> 'medium'
    doc.documentElement.setAttribute('data-agy-pin-overview', '');
    const ctrlFallback = createTopBarUnifiedTabs(doc, { enabled: true });
    doc.querySelector('[data-testid="agy-topbar-conversation-tab"]').click();
    assert.equal(mockCtx.breakpoint, 'medium');
    doc.documentElement.removeAttribute('data-agy-pin-overview');
    ctrlFallback.dispose();
  } finally {
    dom.window.requestAnimationFrame = origRaf;
    globalThis.AbortController = origAbort;
  }
});

test('selecting Powertools agy-ext-aux-tab exits main-chat while close button keeps main-chat', () => {
  const dom = createMockTopbarDom({ maximized: true });
  const origAbort = globalThis.AbortController;
  const origRaf = dom.window.requestAnimationFrame;
  globalThis.AbortController = dom.window.AbortController;
  dom.window.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const doc = dom.window.document;
    const strip = doc.querySelector('[data-side-panel-strip]');
    const spBody = doc.querySelector('[data-side-panel-body]');
    const tabWrap = doc.createElement('div');
    tabWrap.setAttribute('data-agy-powertools-root', 'ext-aux-tab');
    tabWrap.innerHTML = `<div class="pt-aux-tab" role="tab" tabindex="0" data-active="false" data-testid="agy-ext-aux-tab"><span class="pt-aux-tab-title">Subagent</span><button type="button" data-testid="agy-ext-aux-tab-close">x</button></div>`;
    strip.firstElementChild.appendChild(tabWrap);

    const extTab = doc.querySelector('[data-testid="agy-ext-aux-tab"]');
    const extLabel = extTab.querySelector('.pt-aux-tab-title');
    const extClose = doc.querySelector('[data-testid="agy-ext-aux-tab-close"]');

    const ctrl = createTopBarUnifiedTabs(doc, { enabled: true });
    const convBtn = doc.querySelector('[data-testid="agy-topbar-conversation-tab"]');

    // Close button inside ext tab does not exit main-chat
    convBtn.click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    extClose.click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');

    // Clicking ext tab body (even without changing native data-active-tab-id) exits main-chat
    extLabel.click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);
    assert.equal(spBody.classList.contains('agy-utab-body-hidden'), false);

    // Re-entering main-chat while ext tab already has data-active="true", then clicking it still exits main-chat
    extTab.setAttribute('data-active', 'true');
    convBtn.click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    extLabel.click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);

    // Pressing Enter on ext tab exits main-chat
    convBtn.click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    extTab.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);

    // Programmatic activation (data-active flips false -> true) + sync() exits main-chat
    extTab.setAttribute('data-active', 'false');
    convBtn.click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    extTab.setAttribute('data-active', 'true');
    ctrl.sync();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);

    ctrl.dispose();
  } finally {
    dom.window.requestAnimationFrame = origRaf;
    globalThis.AbortController = origAbort;
  }
});

test('switching conversations in maximized mode lands on main-chat instead of browser across transient mounts and active-tab hydration', () => {
  const dom = createMockTopbarDom({ maximized: true, url: 'http://localhost/c/conv_a' });
  const origAbort = globalThis.AbortController;
  const origRaf = dom.window.requestAnimationFrame;
  globalThis.AbortController = dom.window.AbortController;
  dom.window.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const doc = dom.window.document;
    const sheet = doc.querySelector('.agy-sheet');
    const strip = doc.querySelector('[data-side-panel-strip]');
    const spBody = doc.querySelector('[data-side-panel-body]');
    const convSeg = doc.querySelector('[data-testid="breadcrumb-segment"][aria-label^="Conversation:"]');

    const sidebar = doc.createElement('div');
    sidebar.innerHTML = `
      <div data-testid="conversation-row-sidebar"><a href="/c/conv_b"><span>Conv B</span></a></div>
      <a data-testid="agy-sidebar-running-item" href="/c/conv_c">Conv C</a>
    `;
    sidebar.addEventListener('click', e => {
      if (e.target.closest('a[href]')) e.preventDefault();
    });
    doc.body.appendChild(sidebar);

    const ctrl = createTopBarUnifiedTabs(doc, { enabled: true });
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);

    // 1. Click sidebar conversation while maximized viewing browser -> enters main-chat & arms pending shield
    doc.querySelector('[data-testid="conversation-row-sidebar"] a span').click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    assert.equal(doc.documentElement.getAttribute('data-agy-utab-pending-chat'), 'true');

    // Simulate transient route transition (empty breadcrumb title) + target mount hydrating a different active tab
    // main-chat MUST remain active during transient empty title so there is no 1-frame flash
    dom.window.history.pushState({}, '', '/c/conv_b');
    convSeg.textContent = '';
    convSeg.setAttribute('aria-label', 'Conversation: ');
    ctrl.sync();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    assert.equal(doc.documentElement.getAttribute('data-agy-utab-pending-chat'), 'true');
    assert.equal(spBody.classList.contains('agy-utab-body-hidden'), true);

    convSeg.textContent = 'Conv B';
    convSeg.setAttribute('aria-label', 'Conversation: Conv B');
    strip.setAttribute('data-active-tab-id', 'file_2');
    ctrl.sync();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    assert.equal(spBody.classList.contains('agy-utab-body-hidden'), true);

    // Explicitly clicking a native browser/file tab during settle window still exits main-chat and clears shield
    strip.querySelector('button[data-tab-id="browser_1"]').click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);
    assert.equal(doc.documentElement.getAttribute('data-agy-utab-pending-chat'), null);
    assert.equal(spBody.classList.contains('agy-utab-body-hidden'), false);

    // 2. Clicking running-group item switches to main-chat even across target tab hydration
    doc.querySelector('[data-testid="agy-sidebar-running-item"]').click();
    dom.window.history.pushState({}, '', '/c/conv_c');
    strip.setAttribute('data-active-tab-id', 'browser_1');
    ctrl.sync();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');

    // 3. Programmatic router navigation (onConversationNavigate) enters main-chat
    strip.querySelector('button[data-tab-id="file_2"]').click();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);
    ctrl.onConversationNavigate('conv_d');
    dom.window.history.pushState({}, '', '/c/conv_d');
    strip.setAttribute('data-active-tab-id', 'browser_1');
    ctrl.sync();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');

    ctrl.dispose();
  } finally {
    dom.window.requestAnimationFrame = origRaf;
    globalThis.AbortController = origAbort;
  }
});

test('navigating from a non-maximized page into a maximized conversation defaults to main-chat', () => {
  const dom = createMockTopbarDom({ maximized: false, url: 'http://localhost/' });
  const origAbort = globalThis.AbortController;
  const origRaf = dom.window.requestAnimationFrame;
  globalThis.AbortController = dom.window.AbortController;
  dom.window.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const doc = dom.window.document;
    const sheet = doc.querySelector('.agy-sheet');
    const spBody = doc.querySelector('[data-side-panel-body]');
    const strip = doc.querySelector('[data-side-panel-strip]');
    const ctrl = createTopBarUnifiedTabs(doc, { enabled: true });
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);

    dom.window.history.pushState({}, '', '/c/conv_max');
    sheet.setAttribute('data-side-panel-maximized', 'true');
    strip.setAttribute('data-active-tab-id', 'browser_1');
    ctrl.sync();

    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    assert.equal(spBody.classList.contains('agy-utab-body-hidden'), true);
    ctrl.dispose();
  } finally {
    dom.window.requestAnimationFrame = origRaf;
    globalThis.AbortController = origAbort;
  }
});

test('after conversation open settle window expires, a newly opened side-panel tab still exits main-chat', async () => {
  const dom = createMockTopbarDom({ maximized: true, url: 'http://localhost/c/conv_a' });
  const origAbort = globalThis.AbortController;
  const origRaf = dom.window.requestAnimationFrame;
  globalThis.AbortController = dom.window.AbortController;
  dom.window.requestAnimationFrame = fn => { fn(); return 1; };

  try {
    const doc = dom.window.document;
    const strip = doc.querySelector('[data-side-panel-strip]');
    const ctrl = createTopBarUnifiedTabs(doc, { enabled: true, conversationOpenSettleMs: 30 });

    ctrl.onConversationNavigate('conv_b');
    dom.window.history.pushState({}, '', '/c/conv_b');
    ctrl.sync();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');

    await new Promise(r => setTimeout(r, 50));

    const newTab = doc.createElement('div');
    newTab.className = 'agy-aux-tab';
    newTab.innerHTML = '<button type="button" data-tab-id="artifact_new" title="Plan"><span>Plan</span></button>';
    strip.firstElementChild.nextElementSibling.appendChild(newTab);
    strip.setAttribute('data-active-tab-id', 'artifact_new');
    ctrl.sync();
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), null);

    ctrl.dispose();
  } finally {
    dom.window.requestAnimationFrame = origRaf;
    globalThis.AbortController = origAbort;
  }
});

test('zero-frame shield arms immediately on click and MutationObserver microtask syncs before rAF on maximize', async () => {
  const dom = createMockTopbarDom({ maximized: false, docked: true, url: 'http://localhost/' });
  const origAbort = globalThis.AbortController;
  const origObserver = globalThis.MutationObserver;
  const origRaf = dom.window.requestAnimationFrame;
  const origCancelRaf = dom.window.cancelAnimationFrame;
  globalThis.AbortController = dom.window.AbortController;
  globalThis.MutationObserver = dom.window.MutationObserver;

  let rafExecuted = false;
  dom.window.requestAnimationFrame = fn => setTimeout(() => {
    rafExecuted = true;
    fn();
  }, 50);
  dom.window.cancelAnimationFrame = id => clearTimeout(id);

  try {
    const doc = dom.window.document;
    const sheet = doc.querySelector('.agy-sheet');
    const spBody = doc.querySelector('[data-side-panel-body]');
    const link = doc.createElement('a');
    link.href = '/c/conv_max';
    link.textContent = 'Open Conv';
    link.addEventListener('click', e => e.preventDefault());
    doc.body.appendChild(link);

    const ctrl = createTopBarUnifiedTabs(doc, { enabled: true, conversationOpenSettleMs: 30 });
    assert.equal(doc.querySelector('style[data-agy-topbar-tabs-style]'), null);

    // Clicking conversation link from non-maximized page immediately injects shield CSS and arms pending attr
    link.click();
    const styleEl = doc.querySelector('style[data-agy-topbar-tabs-style]');
    assert.ok(styleEl);
    assert.ok(styleEl.textContent.includes('data-agy-utab-pending-chat'));
    assert.equal(doc.documentElement.getAttribute('data-agy-utab-pending-chat'), 'true');

    // Target route mounts maximized -> MutationObserver microtask syncs before rAF fires
    dom.window.history.pushState({}, '', '/c/conv_max');
    sheet.removeAttribute('data-side-panel-docked');
    sheet.setAttribute('data-side-panel-maximized', 'true');
    await Promise.resolve();
    await new Promise(r => setTimeout(r, 5));
    assert.equal(rafExecuted, false);
    assert.equal(doc.documentElement.getAttribute('data-agy-topbar-view'), 'main-chat');
    assert.equal(spBody.classList.contains('agy-utab-body-hidden'), true);

    // Shield attribute cleans up automatically after settle timeout
    await new Promise(r => setTimeout(r, 60));
    assert.equal(doc.documentElement.getAttribute('data-agy-utab-pending-chat'), null);

    ctrl.dispose();
  } finally {
    dom.window.requestAnimationFrame = origRaf;
    dom.window.cancelAnimationFrame = origCancelRaf;
    globalThis.MutationObserver = origObserver;
    globalThis.AbortController = origAbort;
  }
});
