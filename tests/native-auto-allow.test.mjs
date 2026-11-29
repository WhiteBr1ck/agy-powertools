import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  classifyApprovalOptionText,
  classifyApprovalCard,
  selectApprovalOption,
  findApprovalCards,
  isTurboModeActive,
  installAutoAllow
} from '../lib/native-auto-allow.mjs';
import { appendAutoAllowLog, readAutoAllowLog, sanitizeAutoAllowLogEntry } from '../lib/native-host.mjs';

function makeElement(tagName, { attrs = {}, classes = [], text = '', disabled = false, children = [], onClick = null } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const classSet = new Set(classes);
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    isConnected: true,
    disabled,
    hidden: false,
    style: {},
    parentElement: null,
    childNodes: [],
    clicks: 0,
    get textContent() {
      if (this.childNodes.length) return this.childNodes.map(c => c.textContent).join(' ');
      return text;
    },
    getAttribute(name) {
      return attrMap.has(name) ? attrMap.get(name) : null;
    },
    setAttribute(name, value) {
      attrMap.set(name, String(value));
    },
    hasAttribute(name) {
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
    contains(other) {
      for (let cur = other; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    append(...nodes) {
      for (const child of nodes) {
        child.parentElement = this;
        this.childNodes.push(child);
      }
    },
    click() {
      this.clicks++;
      if (typeof onClick === 'function') onClick(this);
    }
  };
  el._classSet = classSet;
  if (children.length) el.append(...children);
  return el;
}

function matchesSingle(el, sel) {
  if (!sel) return false;
  if (sel.startsWith('.')) return el._classSet.has(sel.slice(1));
  if (sel.startsWith('[')) {
    const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel);
    if (!m) return false;
    const [, attr, val] = m;
    if (val === undefined) return el.hasAttribute(attr);
    return el.getAttribute(attr) === val;
  }
  const tagMatch = /^([a-z0-9_-]+)(.*)$/i.exec(sel);
  if (!tagMatch) return false;
  const [, tag, rest] = tagMatch;
  if (el.tagName !== tag.toUpperCase()) return false;
  if (!rest) return true;
  return matchesSingle(el, rest);
}

function buildConversationDom({
  modeLabel = 'Turbo',
  promptTitle = 'Allow run admin-next typecheck with BypassSandbox?',
  options = [
    { label: '1 是，仅本次允许', selected: true },
    { label: "2 是，并在本会话中始终允许 'pnpm --filter @repo/admin-next typecheck'", selected: false },
    { label: "3 是，并始终允许 'pnpm --filter @repo/admin-next typecheck'", selected: false },
    { label: '4 否（告诉智能体改用什么方式处理）', selected: false }
  ],
  submitLabel = '提交 ↵',
  skipLabel = '跳过'
} = {}) {
  const optionEls = options.map(opt => {
    const el = makeElement('button', {
      attrs: { role: 'radio', 'aria-checked': opt.selected ? 'true' : 'false' },
      text: opt.label,
      onClick(target) {
        for (const sibling of optionEls) sibling.setAttribute('aria-checked', sibling === target ? 'true' : 'false');
      }
    });
    return el;
  });
  const skipBtn = makeElement('button', { text: skipLabel });
  const submitBtn = makeElement('button', { text: submitLabel });
  const footerActions = makeElement('div', { children: [skipBtn, submitBtn] });
  const titleEl = makeElement('div', { text: promptTitle });
  const optionList = makeElement('div', { attrs: { role: 'radiogroup' }, children: optionEls });
  const card = makeElement('div', { children: [titleEl, optionList, footerActions] });

  const modeBtn = makeElement('button', { text: modeLabel });
  const composerFooter = makeElement('div', { classes: ['agy-composer-footer'], children: [modeBtn] });
  const composerCard = makeElement('div', { classes: ['surface-composer-card'], children: [composerFooter] });
  const convView = makeElement('div', { attrs: { 'data-testid': 'conversation-view' }, children: [card, composerCard] });
  const body = makeElement('body', { children: [convView] });
  const document = {
    body,
    querySelectorAll: sel => body.querySelectorAll(sel),
    querySelector: sel => body.querySelector(sel)
  };
  return { document, body, convView, card, optionEls, submitBtn, skipBtn, modeBtn };
}

test('classifyApprovalOptionText identifies once, session, global, and deny options in EN/zh-CN/zh-TW', () => {
  assert.equal(classifyApprovalOptionText('1 Yes, allow this time'), 'once');
  assert.equal(classifyApprovalOptionText('1 是，仅本次允许'), 'once');
  assert.equal(classifyApprovalOptionText('1 是，僅本次允許'), 'once');
  assert.equal(classifyApprovalOptionText("2 Yes, and always allow 'pnpm test' in this conversation"), 'session');
  assert.equal(classifyApprovalOptionText("2 是，并在本会话中始终允许 'pnpm test'"), 'session');
  assert.equal(classifyApprovalOptionText("3 Yes, and always allow 'pnpm test'"), 'global');
  assert.equal(classifyApprovalOptionText("3 是，并始终允许 'pnpm test'"), 'global');
  assert.equal(classifyApprovalOptionText('4 No (tell the agent what to do instead)'), 'deny-strong');
  assert.equal(classifyApprovalOptionText('4 否（告诉智能体改用什么方式处理）'), 'deny-strong');
  assert.equal(classifyApprovalOptionText('1 Option A'), null);
  assert.equal(classifyApprovalOptionText('2 Keep current layout'), null);
});

test('autoAllow approves subagent BypassSandbox prompt in Turbo mode with scope once or session', async () => {
  const domOnce = buildConversationDom();
  const approvedOnce = [];
  const acOnce = new AbortController();
  const optsOnce = { enabled: true, autoAllow: true, autoAllowTurboOnly: true, autoAllowScope: 'once' };

  installAutoAllow(domOnce.document, {
    getOptions: () => optsOnce,
    signal: acOnce.signal,
    observeDelayMs: 0,
    submitDelayMs: 0,
    pollIntervalMs: 0,
    onApproved: info => approvedOnce.push(info)
  });

  // Option 1 is already selected -> submits directly without extra option click.
  assert.equal(domOnce.optionEls[0].clicks, 0);
  assert.equal(domOnce.submitBtn.clicks, 1);
  assert.equal(approvedOnce.length, 1);
  assert.equal(approvedOnce[0].optionKind, 'once');
  acOnce.abort();

  // Session scope selects option 2 first, then clicks Submit.
  const domSession = buildConversationDom();
  const approvedSession = [];
  const acSession = new AbortController();
  const optsSession = { enabled: true, autoAllow: true, autoAllowTurboOnly: true, autoAllowScope: 'session' };

  installAutoAllow(domSession.document, {
    getOptions: () => optsSession,
    signal: acSession.signal,
    observeDelayMs: 0,
    submitDelayMs: 5,
    pollIntervalMs: 0,
    onApproved: info => approvedSession.push(info)
  });

  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(domSession.optionEls[1].clicks, 1);
  assert.equal(domSession.optionEls[2].clicks, 0); // Never clicks global permanent allow.
  assert.equal(domSession.submitBtn.clicks, 1);
  assert.equal(approvedSession.length, 1);
  assert.equal(approvedSession[0].optionKind, 'session');
  acSession.abort();
});

test('autoAllow respects session fallback to once and never chooses global permanent allow', () => {
  const dom = buildConversationDom({
    options: [
      { label: '1 Yes, allow this time', selected: true },
      { label: "2 Yes, and always allow 'rm -rf tmp'", selected: false },
      { label: '3 No (tell the agent what to do instead)', selected: false }
    ],
    submitLabel: 'Submit',
    skipLabel: 'Skip'
  });
  const matches = findApprovalCards(dom.document);
  assert.equal(matches.length, 1);
  const picked = selectApprovalOption(matches[0], 'session');
  assert.equal(picked.kind, 'once');
  assert.equal(picked.el, dom.optionEls[0]);
});

test('autoAllow works across all localized languages via originalText callback', () => {
  const originalMap = new WeakMap();
  const dom = buildConversationDom({
    options: [
      { label: '1 Oui, autoriser cette fois', selected: true },
      { label: '2 Oui, et toujours autoriser dans cette conversation', selected: false },
      { label: '3 Non (indiquer à l’agent quoi faire)', selected: false }
    ],
    submitLabel: 'Envoyer',
    skipLabel: 'Ignorer'
  });
  originalMap.set(dom.optionEls[0], '1 Yes, allow this time');
  originalMap.set(dom.optionEls[1], "2 Yes, and always allow 'npm test' in this conversation");
  originalMap.set(dom.optionEls[2], '3 No (tell the agent what to do instead)');
  originalMap.set(dom.submitBtn, 'Submit');
  originalMap.set(dom.modeBtn, 'Turbo');

  const matches = findApprovalCards(dom.document, { getOriginalText: el => originalMap.get(el) || el.textContent });
  assert.equal(matches.length, 1);
  assert.equal(isTurboModeActive(matches[0].card, dom.document, { getOriginalText: el => originalMap.get(el) || el.textContent }), true);
});

test('autoAllow respects autoAllowTurboOnly toggle and enabled/autoAllow off states', () => {
  const dom = buildConversationDom({ modeLabel: 'Ask' });
  const opts = { enabled: true, autoAllow: true, autoAllowTurboOnly: true, autoAllowScope: 'once' };
  const ac = new AbortController();

  const ctrl = installAutoAllow(dom.document, {
    getOptions: () => opts,
    signal: ac.signal,
    observeDelayMs: 0,
    submitDelayMs: 0,
    pollIntervalMs: 0
  });
  assert.equal(dom.submitBtn.clicks, 0);

  // Turning off autoAllowTurboOnly allows approval in Ask mode immediately on sync().
  opts.autoAllowTurboOnly = false;
  ctrl.sync();
  assert.equal(dom.submitBtn.clicks, 1);

  // Turning off autoAllow stops further approvals.
  opts.autoAllow = false;
  ctrl.sync();
  const dom2 = buildConversationDom({ modeLabel: 'Turbo' });
  const ac2 = new AbortController();
  installAutoAllow(dom2.document, {
    getOptions: () => ({ enabled: true, autoAllow: false, autoAllowTurboOnly: true, autoAllowScope: 'once' }),
    signal: ac2.signal,
    observeDelayMs: 0,
    submitDelayMs: 0,
    pollIntervalMs: 0
  });
  assert.equal(dom2.submitBtn.clicks, 0);
  ac.abort();
  ac2.abort();
});

test('autoAllow never clicks normal ask_question polls, delete modals, or Powertools UI', () => {
  // 1. Normal ask_question card with options and Submit button.
  const pollDom = buildConversationDom({
    promptTitle: 'Which scope should be default?',
    options: [
      { label: '1 Only this time (Recommended)', selected: true },
      { label: '2 Entire session', selected: false },
      { label: '3 Other', selected: false }
    ],
    submitLabel: 'Submit'
  });
  assert.equal(findApprovalCards(pollDom.document).length, 0);

  // 2. Generic Yes/No poll without allow semantics.
  const yesNoPoll = buildConversationDom({
    promptTitle: 'Continue refactoring this file?',
    options: [
      { label: '1 Yes', selected: true },
      { label: '2 No', selected: false }
    ],
    submitLabel: 'Submit'
  });
  assert.equal(findApprovalCards(yesNoPoll.document).length, 0);

  // 3. Delete confirmation modal.
  const deleteBtn = makeElement('button', { text: 'Delete' });
  const cancelBtn = makeElement('button', { text: 'Cancel' });
  const deleteDialog = makeElement('div', { children: [makeElement('div', { text: 'Delete Conversation' }), deleteBtn, cancelBtn] });
  const body = makeElement('body', { children: [deleteDialog] });
  const deleteDoc = { body, querySelectorAll: s => body.querySelectorAll(s), querySelector: s => body.querySelector(s) };
  assert.equal(findApprovalCards(deleteDoc).length, 0);

  // 4. Approval-like DOM inside Powertools management page is excluded.
  const ptDom = buildConversationDom();
  ptDom.convView.setAttribute('data-agy-management-page', '');
  assert.equal(findApprovalCards(ptDom.document).length, 0);
});

test('autoAllow enforces cooldown and maxAttempts cap to prevent infinite click loops', () => {
  const dom = buildConversationDom();
  const opts = { enabled: true, autoAllow: true, autoAllowTurboOnly: true, autoAllowScope: 'once' };
  const ac = new AbortController();

  const ctrl = installAutoAllow(dom.document, {
    getOptions: () => opts,
    signal: ac.signal,
    observeDelayMs: 0,
    submitDelayMs: 0,
    cooldownMs: 0,
    maxAttempts: 2,
    pollIntervalMs: 0
  });
  // Initial sync ran attempt #1.
  assert.equal(dom.submitBtn.clicks, 1);
  ctrl.scan(); // Attempt #2
  assert.equal(dom.submitBtn.clicks, 2);
  ctrl.scan(); // Capped at maxAttempts = 2
  assert.equal(dom.submitBtn.clicks, 2);

  // Cooldown blocks rapid rescans within cooldownMs.
  const domCool = buildConversationDom();
  const acCool = new AbortController();
  const ctrlCool = installAutoAllow(domCool.document, {
    getOptions: () => opts,
    signal: acCool.signal,
    observeDelayMs: 0,
    submitDelayMs: 0,
    cooldownMs: 60000,
    maxAttempts: 3,
    pollIntervalMs: 0
  });
  assert.equal(domCool.submitBtn.clicks, 1);
  ctrlCool.scan();
  assert.equal(domCool.submitBtn.clicks, 1);

  ac.abort();
  acCool.abort();
});

test('autoAllow supports compact inline Allow / Deny permission bars', () => {
  const allowBtn = makeElement('button', { text: 'Allow once' });
  const denyBtn = makeElement('button', { text: 'Deny' });
  const bar = makeElement('div', { children: [allowBtn, denyBtn] });
  const modeBtn = makeElement('button', { text: 'Turbo' });
  const composer = makeElement('div', { classes: ['surface-composer-card'], children: [modeBtn] });
  const view = makeElement('div', { attrs: { 'data-testid': 'conversation-view' }, children: [bar, composer] });
  const body = makeElement('body', { children: [view] });
  const doc = { body, querySelectorAll: s => body.querySelectorAll(s), querySelector: s => body.querySelector(s) };

  const match = classifyApprovalCard(bar);
  assert.equal(match?.mode, 'inline');

  const ac = new AbortController();
  installAutoAllow(doc, {
    getOptions: () => ({ enabled: true, autoAllow: true, autoAllowTurboOnly: true, autoAllowScope: 'once' }),
    signal: ac.signal,
    observeDelayMs: 0,
    pollIntervalMs: 0
  });
  assert.equal(allowBtn.clicks, 1);
  assert.equal(denyBtn.clicks, 0);
  ac.abort();
});

test('autoAllow emits structured approved and deduplicated skipped events and rotates persistent JSONL logs', () => {
  // 1. Skipped event when not in Turbo mode is emitted once per card+reason with composer button diagnostics.
  const askDom = buildConversationDom({ modeLabel: 'Ask' });
  const events = [];
  const ac = new AbortController();
  const ctrl = installAutoAllow(askDom.document, {
    getOptions: () => ({ enabled: true, autoAllow: true, autoAllowTurboOnly: true, autoAllowScope: 'once' }),
    signal: ac.signal,
    observeDelayMs: 0,
    submitDelayMs: 0,
    pollIntervalMs: 0,
    onEvent: e => events.push(e)
  });
  ctrl.scan();
  ctrl.scan();
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'skipped');
  assert.equal(events[0].reason, 'not-turbo');
  assert.deepEqual(events[0].composerButtons, ['Ask']);
  assert.match(events[0].promptSummary, /BypassSandbox/);
  assert.equal(ctrl.getLog().length, 1);
  ac.abort();

  // 2. Approved event captures scope, optionKind, optionText, and promptSummary.
  const turboDom = buildConversationDom({ modeLabel: 'Turbo' });
  const approvedEvents = [];
  const ac2 = new AbortController();
  installAutoAllow(turboDom.document, {
    getOptions: () => ({ enabled: true, autoAllow: true, autoAllowTurboOnly: true, autoAllowScope: 'once' }),
    signal: ac2.signal,
    observeDelayMs: 0,
    submitDelayMs: 0,
    pollIntervalMs: 0,
    onEvent: e => approvedEvents.push(e)
  });
  assert.equal(approvedEvents.length, 1);
  assert.equal(approvedEvents[0].event, 'approved');
  assert.equal(approvedEvents[0].optionKind, 'once');
  assert.equal(approvedEvents[0].attempt, 1);
  assert.match(approvedEvents[0].optionText, /仅本次允许/);
  ac2.abort();

  // 3. Host JSONL log sanitizes invalid events and rotates at maxEntries.
  const dir = mkdtempSync(join(tmpdir(), 'agy-autoallow-log-'));
  try {
    assert.equal(sanitizeAutoAllowLogEntry({ event: 'invalid' }), null);
    assert.equal(appendAutoAllowLog(dir, { event: 'unknown' }), null);
    for (let i = 1; i <= 5; i++) {
      const saved = appendAutoAllowLog(dir, {
        event: i % 2 === 0 ? 'skipped' : 'approved',
        conversationId: `conv-${i}`,
        mode: 'options',
        scope: 'session',
        optionKind: 'session',
        reason: i % 2 === 0 ? 'not-turbo' : '',
        promptSummary: `Prompt line ${i}\nwith newline`,
        composerButtons: ['Ask', 'Gemini']
      }, { maxEntries: 3 });
      assert.ok(saved);
      assert.equal(saved.promptSummary.includes('\n'), false);
    }
    const items = readAutoAllowLog(dir, { limit: 10 });
    assert.equal(items.length, 3);
    assert.deepEqual(items.map(x => x.conversationId), ['conv-3', 'conv-4', 'conv-5']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
