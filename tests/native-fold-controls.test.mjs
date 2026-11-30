import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { installFoldControls } from '../lib/native-fold-controls.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

function makeElement(tagName, {
  attrs = {},
  classes = [],
  hidden = false,
  disabled = false,
  style = {},
  children = [],
  reactProps = null
} = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const classSet = new Set(classes);
  if (attrMap.has('class')) {
    for (const c of String(attrMap.get('class')).split(/\s+/).filter(Boolean)) classSet.add(c);
  }
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    isConnected: true,
    hidden,
    disabled,
    style: { ...style },
    parentElement: null,
    childNodes: [],
    domClicks: 0,
    reactClicks: 0,
    onDomClick: null,
    get className() {
      return [...classSet].join(' ');
    },
    set className(val) {
      classSet.clear();
      for (const c of String(val || '').split(/\s+/).filter(Boolean)) classSet.add(c);
    },
    getAttribute(name) {
      if (name === 'class') return classSet.size ? [...classSet].join(' ') : (attrMap.has('class') ? attrMap.get('class') : null);
      return attrMap.has(name) ? attrMap.get(name) : null;
    },
    setAttribute(name, value) {
      if (name === 'class') this.className = value;
      else attrMap.set(name, String(value));
    },
    hasAttribute(name) {
      if (name === 'class') return classSet.size > 0 || attrMap.has('class');
      return attrMap.has(name);
    },
    matches(selector) {
      return selector.split(',').some(part => matchesSingle(this, part.trim()));
    },
    closest(selector) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      const visit = node => {
        for (const child of node.childNodes) {
          if (child.nodeType !== 1) continue;
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      };
      visit(this);
      return out;
    },
    querySelector(selector) {
      if (selector.startsWith(':scope > ')) {
        const sub = selector.slice(':scope > '.length).trim();
        return this.childNodes.find(child => child.nodeType === 1 && child.matches(sub)) || null;
      }
      return this.querySelectorAll(selector)[0] || null;
    },
    append(...nodes) {
      for (const node of nodes) {
        node.parentElement = this;
        node.isConnected = true;
        this.childNodes.push(node);
      }
    },
    click() {
      this.domClicks += 1;
      if (typeof this.onDomClick === 'function') this.onDomClick();
    }
  };

  if (reactProps) {
    el.__reactProps$test123 = reactProps;
  }

  for (const child of children) el.append(child);
  return el;
}

function matchesSingle(el, raw) {
  if (!raw || !el || el.nodeType !== 1) return false;
  let rest = raw;
  const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    rest = rest.slice(tagMatch[1].length);
  }
  const classMatches = rest.match(/\.[a-zA-Z0-9_-]+/g) || [];
  for (const cls of classMatches) {
    if (!el.className.split(/\s+/).includes(cls.slice(1))) return false;
  }
  const attrRegex = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
  let m;
  while ((m = attrRegex.exec(rest)) !== null) {
    const attrName = m[1].trim();
    if (m[2] !== undefined) {
      if (el.getAttribute(attrName) !== m[2]) return false;
    } else if (!el.hasAttribute(attrName)) {
      return false;
    }
  }
  return true;
}

function makeMockDocument() {
  const listeners = new Map();
  const body = makeElement('body');
  const root = makeElement('html', { children: [body] });
  return {
    body,
    documentElement: root,
    querySelectorAll(selector) {
      return root.querySelectorAll(selector);
    },
    querySelector(selector) {
      return root.querySelector(selector);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event) {
      for (const fn of listeners.get(type) || []) fn(event);
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    }
  };
}

function makeThinkingButton(expanded = 'false', { withReactProps = true } = {}) {
  const btn = makeElement('button', {
    attrs: {
      'data-testid': 'thinking-collapsible-trigger',
      'aria-expanded': expanded
    },
    reactProps: withReactProps
      ? {
          onClick() {
            btn.reactClicks += 1;
            const cur = btn.getAttribute('aria-expanded') === 'true';
            btn.setAttribute('aria-expanded', String(!cur));
          }
        }
      : null
  });
  btn.onDomClick = () => {
    const cur = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-expanded', String(!cur));
  };
  return btn;
}

function makeMcpStep({ expanded = 'true', state = 'done', withReactProps = true } = {}) {
  const trigger = makeElement('div', {
    attrs: {
      role: 'button',
      'aria-expanded': expanded
    },
    reactProps: withReactProps
      ? {
          onClick() {
            trigger.reactClicks += 1;
            const cur = trigger.getAttribute('aria-expanded') === 'true';
            trigger.setAttribute('aria-expanded', String(!cur));
          }
        }
      : null
  });
  trigger.onDomClick = () => {
    const cur = trigger.getAttribute('aria-expanded') === 'true';
    trigger.setAttribute('aria-expanded', String(!cur));
  };
  const extraChildren = [];
  if (state === 'running') {
    extraChildren.push(makeElement('span', { classes: ['animate-shimmer-text'] }));
  } else if (state === 'error') {
    extraChildren.push(makeElement('svg', { classes: ['stroke-red-600'] }));
  }
  const step = makeElement('div', {
    attrs: { 'data-testid': 'mcp-tool-step' },
    children: [trigger, ...extraChildren]
  });
  return { step, trigger };
}

test('autoExpandThinking expands main thinking blocks, skips excluded/disabled/hidden, and respects manual collapse', () => {
  const doc = makeMockDocument();
  const mainBtn = makeThinkingButton('false');
  const hiddenBtn = makeThinkingButton('false');
  hiddenBtn.style.display = 'none';
  const disabledBtn = makeThinkingButton('false');
  disabledBtn.disabled = true;
  const subagentHost = makeElement('div', { attrs: { 'data-testid': 'agy-subagent-workspace' } });
  const subagentBtn = makeThinkingButton('false');
  subagentHost.append(subagentBtn);
  doc.body.append(mainBtn, hiddenBtn, disabledBtn, subagentHost);

  const opts = { enabled: true, autoExpandThinking: true, autoCollapseMcp: false };
  const ctrl = installFoldControls(doc, { getOptions: () => opts, cooldownMs: 0 });

  assert.equal(mainBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(hiddenBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(disabledBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(subagentBtn.getAttribute('aria-expanded'), 'false');

  // Trusted user click collapses the block; subsequent scans must not re-expand it.
  doc.dispatch('click', { type: 'click', target: mainBtn, isTrusted: true });
  mainBtn.setAttribute('aria-expanded', 'false');
  assert.equal(ctrl.scan(), 0);
  assert.equal(mainBtn.getAttribute('aria-expanded'), 'false');

  // Untrusted click must not forge a user override.
  const secondBtn = makeThinkingButton('false');
  doc.body.append(secondBtn);
  secondBtn.setAttribute('aria-expanded', 'true');
  doc.dispatch('click', { type: 'click', target: secondBtn, isTrusted: false });
  secondBtn.setAttribute('aria-expanded', 'false');
  assert.equal(ctrl.scan(), 1);
  assert.equal(secondBtn.getAttribute('aria-expanded'), 'true');

  // User manually re-expanding via Enter key clears the collapse override.
  doc.dispatch('keydown', { type: 'keydown', key: 'Enter', target: mainBtn, isTrusted: true });
  mainBtn.setAttribute('aria-expanded', 'false');
  assert.equal(ctrl.scan(), 1);
  assert.equal(mainBtn.getAttribute('aria-expanded'), 'true');

  ctrl.dispose();
});

test('autoCollapseMcp supports always and done modes and respects manual expand overrides', () => {
  const doc = makeMockDocument();
  const running = makeMcpStep({ expanded: 'true', state: 'running' });
  const errored = makeMcpStep({ expanded: 'true', state: 'error' });
  const finished = makeMcpStep({ expanded: 'true', state: 'done' });
  doc.body.append(running.step, errored.step, finished.step);

  const opts = {
    enabled: true,
    autoExpandThinking: false,
    autoCollapseMcp: true,
    autoCollapseMcpMode: 'done'
  };
  const ctrl = installFoldControls(doc, { getOptions: () => opts, cooldownMs: 0 });

  // In "done" mode, only the completed MCP card collapses.
  assert.equal(running.trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(errored.trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(finished.trigger.getAttribute('aria-expanded'), 'false');

  // User manually expands finished card; it stays open on future scans.
  doc.dispatch('click', { type: 'click', target: finished.trigger, isTrusted: true });
  finished.trigger.setAttribute('aria-expanded', 'true');
  assert.equal(ctrl.scan(), 0);
  assert.equal(finished.trigger.getAttribute('aria-expanded'), 'true');

  // Switching to "always" mode collapses running and error steps as well.
  opts.autoCollapseMcpMode = 'always';
  assert.equal(ctrl.scan(), 2);
  assert.equal(running.trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(errored.trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(finished.trigger.getAttribute('aria-expanded'), 'true');

  ctrl.dispose();
});

test('fold controls use non-bubbling React props when present and pause while blocking overlays are open', async () => {
  const origMutationObserver = globalThis.MutationObserver;
  let observerCallback = null;
  let observerDisconnected = false;
  globalThis.MutationObserver = class MockObserver {
    constructor(cb) { observerCallback = cb; }
    observe() {}
    disconnect() { observerDisconnected = true; }
  };

  try {
    const doc = makeMockDocument();
    const { step, trigger } = makeMcpStep({ expanded: 'true', state: 'done', withReactProps: true });
    let capturedEvent = null;
    const origOnClick = trigger.__reactProps$test123.onClick;
    trigger.__reactProps$test123.onClick = ev => {
      capturedEvent = ev;
      origOnClick(ev);
    };

    const popover = makeElement('div', { attrs: { 'data-testid': 'agy-quick-popover' } });
    doc.body.append(step, popover);

    const opts = { enabled: true, autoExpandThinking: false, autoCollapseMcp: true, autoCollapseMcpMode: 'always' };
    const ctrl = installFoldControls(doc, { getOptions: () => opts, debounceMs: 5, cooldownMs: 0 });

    // Paused while QuickPopover is visible
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    assert.equal(trigger.reactClicks, 0);
    assert.equal(trigger.domClicks, 0);

    // Removing the popover triggers observer rescan without invoking native DOM .click()
    popover.isConnected = false;
    doc.body.childNodes = doc.body.childNodes.filter(n => n !== popover);
    observerCallback?.([{ target: doc.body, removedNodes: [popover] }]);
    await new Promise(r => setTimeout(r, 25));

    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(trigger.reactClicks, 1);
    assert.equal(trigger.domClicks, 0);
    assert.equal(capturedEvent.bubbles, false);
    assert.equal(capturedEvent.isTrusted, false);

    // Falls back to native DOM .click() only when React props are absent
    const noPropsBtn = makeThinkingButton('false', { withReactProps: false });
    doc.body.append(noPropsBtn);
    opts.autoExpandThinking = true;
    ctrl.sync();
    assert.equal(noPropsBtn.domClicks, 1);
    assert.equal(noPropsBtn.getAttribute('aria-expanded'), 'true');

    ctrl.dispose();
    assert.equal(observerDisconnected, true);
  } finally {
    globalThis.MutationObserver = origMutationObserver;
  }
});

test('fold controls stay bundle-safe, clean up on AbortSignal/dispose, and translate cleanly to zh-TW without middle dots', () => {
  const source = readFileSync(new URL('../lib/native-fold-controls.mjs', import.meta.url), 'utf8')
    .replaceAll('export function', 'function');
  const ctx = {};
  vm.runInContext(source, vm.createContext(ctx));
  assert.equal(typeof ctx.installFoldControls, 'function');

  const doc = makeMockDocument();
  const ac = new AbortController();
  const ctrl = installFoldControls(doc, {
    getOptions: () => ({ enabled: true, autoExpandThinking: true }),
    signal: ac.signal
  });
  assert.equal(doc.listenerCount('click'), 1);
  assert.equal(doc.listenerCount('keydown'), 1);
  ctrl.dispose();
  ac.abort();

  for (const zh of [
    '主对话思考块默认展开',
    '默认关闭。开启后自动展开主对话中的思考过程块（手动点击收起后不再强行展开）。',
    'MCP 工具卡片自动折叠',
    '默认关闭。开启后自动折叠主对话中的普通 MCP 工具参数卡片（手动点击展开后不再强行收起）。',
    '折叠时机',
    '一出现就默认折叠（推荐）',
    '运行中展开，完成后自动收起'
  ]) {
    assert.equal(/[\u00b7\u2022\u2027\u30fb]/.test(zh), false);
    assert.ok(toZhTw(zh).length > 0);
  }
});
