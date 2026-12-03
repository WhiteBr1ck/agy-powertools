import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import {
  createSidebarHoverRail,
  isSidebarHoverRailLocked,
  SIDEBAR_RAIL_WIDTH
} from '../lib/native-sidebar-rail.mjs';
import { nativeSource } from '../lib/native-host.mjs';

function createMockSidebarDom({ collapsed = true, width = '0px' } = {}) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div data-testid="sidebar-split">
      <div style="width:${collapsed ? width : '256px'};visibility:${collapsed ? 'hidden' : 'visible'}">
        <div>
          <div role="navigation" aria-label="Sidebar">
            <div></div>
            <div class="overflow-y-auto">
              <div data-testid="sidebar-navigation-items"><a href="/">New</a></div>
              <input type="text" id="sidebar-input" />
              <button data-testid="settings-button">Settings</button>
            </div>
          </div>
        </div>
      </div>
      <div class="agy-sheet" ${collapsed ? 'data-sidebar-closed="true"' : ''}></div>
    </div>
  </body></html>`);
  return dom;
}

test('collapsed sidebar activates 48px icon rail, expands to floating with browser occluder on hover, and restores on leave', async () => {
  const dom = createMockSidebarDom({ collapsed: true });
  const origAbort = globalThis.AbortController;
  globalThis.AbortController = dom.window.AbortController;
  try {
    const doc = dom.window.document;
    const nav = doc.querySelector('[role="navigation"]');
    const slot = doc.querySelector('[data-testid="sidebar-split"]').firstElementChild;
    const inner = slot.firstElementChild;
    inner.getBoundingClientRect = () => ({ left: 0, right: 256, top: 0, bottom: 800, width: 256, height: 800 });

    const enabled = true;
    const ctrl = createSidebarHoverRail(doc, { enabled: () => enabled });
    assert.equal(doc.documentElement.getAttribute('data-agy-sidebar-rail'), 'collapsed');
    assert.equal(doc.documentElement.style.getPropertyValue('--agy-rail-width'), `${SIDEBAR_RAIL_WIDTH}px`);

    const styleEl = doc.querySelector('style[data-agy-sidebar-rail-style]');
    assert.ok(styleEl);
    assert.ok(styleEl.textContent.includes('data-has-three-layer-browser-hole'));

    // Wait past COLLAPSE_COOLDOWN_MS (350ms), then hover opens floating overlay and sets data-browser-occluder="true"
    await new Promise(r => setTimeout(r, 370));
    nav.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 20, clientY: 120 }));
    await new Promise(r => setTimeout(r, 150));
    assert.equal(doc.documentElement.getAttribute('data-agy-sidebar-rail'), 'floating');
    assert.equal(nav.getAttribute('data-browser-occluder'), 'true');

    // Unhover restores collapsed and clears data-browser-occluder
    doc.body.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 600, clientY: 300 }));
    await new Promise(r => setTimeout(r, 270));
    assert.equal(doc.documentElement.getAttribute('data-agy-sidebar-rail'), 'collapsed');
    assert.equal(nav.getAttribute('data-browser-occluder'), null);

    ctrl.dispose();
    assert.equal(doc.documentElement.getAttribute('data-agy-sidebar-rail'), null);
    assert.equal(doc.querySelector('style[data-agy-sidebar-rail-style]'), null);
  } finally {
    globalThis.AbortController = origAbort;
  }
});

test('isSidebarHoverRailLocked detects focused input inside nav and visible portaled menus', () => {
  const dom = createMockSidebarDom({ collapsed: true });
  const doc = dom.window.document;
  const nav = doc.querySelector('[role="navigation"]');
  assert.equal(isSidebarHoverRailLocked(doc, nav), false);

  const input = doc.getElementById('sidebar-input');
  input.focus();
  assert.equal(isSidebarHoverRailLocked(doc, nav), true);
  input.blur();
  assert.equal(isSidebarHoverRailLocked(doc, nav), false);

  const menu = doc.createElement('div');
  menu.setAttribute('role', 'menu');
  menu.getBoundingClientRect = () => ({ left: 48, top: 100, width: 180, height: 120 });
  doc.body.appendChild(menu);
  assert.equal(isSidebarHoverRailLocked(doc, nav), true);

  menu.remove();
  assert.equal(isSidebarHoverRailLocked(doc, nav), false);
});

test('nativeSource compiles cleanly into browser IIFE bundle with sidebar hover rail included', () => {
  const src = nativeSource('https://127.0.0.1:62837', [], { settingsObj: { enabled: true, sidebarHoverRail: false } });
  assert.doesNotThrow(() => new vm.Script(src, { filename: 'native-bundle-pr1.js' }));
  assert.ok(src.includes('createSidebarHoverRail'));
  assert.ok(readFileSync('lib/native-panels.js', 'utf8').includes('sidebarHoverRail'));
});

test('leaving window or blurring cancels pending hover rail open', async () => {
  const dom = createMockSidebarDom({ collapsed: true });
  const origAbort = globalThis.AbortController;
  globalThis.AbortController = dom.window.AbortController;
  try {
    const doc = dom.window.document;
    const nav = doc.querySelector('[role="navigation"]');
    const ctrl = createSidebarHoverRail(doc, { enabled: true });
    assert.equal(doc.documentElement.getAttribute('data-agy-sidebar-rail'), 'collapsed');

    await new Promise(r => setTimeout(r, 370));

    // Leave window before 100ms open delay expires
    nav.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 20, clientY: 120 }));
    doc.documentElement.dispatchEvent(new dom.window.MouseEvent('mouseleave', { relatedTarget: null }));
    await new Promise(r => setTimeout(r, 150));
    assert.equal(doc.documentElement.getAttribute('data-agy-sidebar-rail'), 'collapsed');
    assert.equal(nav.getAttribute('data-browser-occluder'), null);

    // Blur window before 100ms open delay expires
    nav.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 20, clientY: 120 }));
    dom.window.dispatchEvent(new dom.window.Event('blur'));
    await new Promise(r => setTimeout(r, 150));
    assert.equal(doc.documentElement.getAttribute('data-agy-sidebar-rail'), 'collapsed');
    assert.equal(nav.getAttribute('data-browser-occluder'), null);

    ctrl.dispose();
  } finally {
    globalThis.AbortController = origAbort;
  }
});
