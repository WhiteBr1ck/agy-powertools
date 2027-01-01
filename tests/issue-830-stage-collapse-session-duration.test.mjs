import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  DEFAULT_SETTINGS,
  createSettingsStore,
  normalizeSettings,
  exportSettingsPayload,
  sanitizeImportedSettings
} from '../lib/settings.mjs';
import { parseSessionData, sessionFileSnapshot } from '../lib/session-parser.mjs';
import { SUPPORTED_LANGUAGES, getLocalePack } from '../lib/locales/index.mjs';
import { toZhTw } from '../lib/zh-tw.mjs';

const clientSrc = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');
const uiSrc = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');
const panelsSrc = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
const i18nSrc = readFileSync(new URL('../lib/native-i18n.js', import.meta.url), 'utf8');

function createEl(tag = 'div', attrs = {}, text = '') {
  const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
  const children = [];
  const dataset = new Proxy({}, {
    set(target, prop, val) {
      const str = String(val);
      target[prop] = str;
      const attr = 'data-' + String(prop).replace(/[A-Z]/g, c => '-' + c.toLowerCase());
      attrMap.set(attr, str);
      return true;
    },
    deleteProperty(target, prop) {
      delete target[prop];
      const attr = 'data-' + String(prop).replace(/[A-Z]/g, c => '-' + c.toLowerCase());
      attrMap.delete(attr);
      return true;
    }
  });
  for (const [k, v] of attrMap) {
    if (k.startsWith('data-')) {
      dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    }
  }
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className: attrs.class || '',
    dataset,
    children,
    parentElement: null,
    isConnected: true,
    style: { setProperty() {}, removeProperty() {} },
    get textContent() {
      return children.length ? text + children.map(c => c.textContent).join('') : text;
    },
    set textContent(v) { text = String(v); },
    get firstChild() { return children[0] || null; },
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
    },
    get nextElementSibling() { return this.nextSibling; },
    setAttribute(name, value) {
      const next = String(value);
      attrMap.set(name, next);
      if (name.startsWith('data-')) {
        dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = next;
      }
    },
    getAttribute(name) { return attrMap.has(name) ? attrMap.get(name) : null; },
    removeAttribute(name) {
      attrMap.delete(name);
      if (name.startsWith('data-')) {
        delete dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())];
      }
    },
    hasAttribute(name) { return attrMap.has(name); },
    toggleAttribute(name, force) {
      const next = force === undefined ? !attrMap.has(name) : Boolean(force);
      if (next) this.setAttribute(name, '');
      else this.removeAttribute(name);
      return next;
    },
    append(...items) {
      for (const item of items) {
        if (!item) continue;
        if (item.parentElement) item.remove();
        item.parentElement = this;
        item.isConnected = this.isConnected;
        children.push(item);
      }
    },
    insertBefore(node, ref) {
      if (node.parentElement) node.remove();
      node.parentElement = this;
      node.isConnected = this.isConnected;
      const idx = ref ? children.indexOf(ref) : -1;
      if (idx >= 0) children.splice(idx, 0, node);
      else children.push(node);
      return node;
    },
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      }
      this.isConnected = false;
    },
    contains(target) {
      for (let cur = target; cur; cur = cur.parentElement) if (cur === this) return true;
      return false;
    },
    addEventListener() {},
    removeEventListener() {},
    matches(selectorList) {
      return selectorList.split(',').some(raw => {
        const s = raw.trim();
        if (!s) return false;
        const attrsRe = /\[([^\]=]+)(?:=["']?([^"'\]]*)["']?)?\]/g;
        let m;
        const checks = [];
        let rest = s;
        while ((m = attrsRe.exec(s)) !== null) {
          checks.push([m[1].trim(), m[2]]);
        }
        rest = rest.replace(attrsRe, '').trim();
        const clsMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(x => x[1]);
        const tagPart = rest.replace(/\.[a-zA-Z0-9_-]+/g, '').trim().toUpperCase();
        if (tagPart && tagPart !== '*' && this.tagName !== tagPart) return false;
        for (const cls of clsMatches) {
          if (!String(this.className || '').split(/\s+/).includes(cls)) return false;
        }
        for (const [name, val] of checks) {
          if (val === undefined) {
            if (!this.hasAttribute(name)) return false;
          } else if (this.getAttribute(name) !== val) return false;
        }
        return true;
      });
    },
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.matches(sel)) return cur;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const ch of node.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  };
  return el;
}

function collectNodes(tree, pred, out = []) {
  if (tree == null || typeof tree !== 'object') return out;
  if (Array.isArray(tree)) {
    for (const item of tree) collectNodes(item, pred, out);
    return out;
  }
  if (pred(tree)) out.push(tree);
  if (tree.children) collectNodes(tree.children, pred, out);
  if (tree.props?.children) collectNodes(tree.props.children, pred, out);
  return out;
}

function collectText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object') {
    return collectText(node.children) + collectText(node.props?.children);
  }
  return '';
}

function renderVNode(vnode) {
  if (vnode == null || typeof vnode !== 'object') return vnode;
  if (Array.isArray(vnode)) return vnode.map(renderVNode);
  if (typeof vnode.type === 'function') {
    return renderVNode(vnode.type({ ...(vnode.props || {}), children: vnode.children }));
  }
  return {
    type: vnode.type,
    props: vnode.props || {},
    children: (vnode.children || []).map(renderVNode)
  };
}

test('Issue #830 settings: stageUpdatesCollapse defaults to false, persists, and round-trips export/import', () => {
  assert.equal(DEFAULT_SETTINGS.stageUpdatesCollapse, false);
  assert.equal(normalizeSettings({}).stageUpdatesCollapse, false);
  assert.equal(normalizeSettings({ stageUpdatesCollapse: true }).stageUpdatesCollapse, true);
  assert.equal(normalizeSettings({ stageUpdatesCollapse: 'yes' }).stageUpdatesCollapse, false);

  const dir = mkdtempSync(join(tmpdir(), 'agy-pt-830-settings-'));
  try {
    const store = createSettingsStore(dir);
    assert.equal(store.get().stageUpdatesCollapse, false);
    const updated = store.set({ stageUpdates: true, stageUpdatesCollapse: true });
    assert.equal(updated.stageUpdates, true);
    assert.equal(updated.stageUpdatesCollapse, true);

    const exported = exportSettingsPayload(updated, { pluginVersion: '2.21.0-beta.38' });
    assert.equal(exported.settings.stageUpdatesCollapse, true);
    const imported = sanitizeImportedSettings(exported);
    assert.equal(imported.patch.stageUpdatesCollapse, true);

    const reset = store.reset();
    assert.equal(reset.stageUpdatesCollapse, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Issue #830 session-parser: telemetry.totalDurationMs sums finite turn durations and updates on execution resolution', () => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-pt-830-parser-'));
  const convId = 'conv-issue-830';
  try {
    const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const lines = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2027-01-01T10:00:00.000Z', content: 'Turn 1' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2027-01-01T10:00:10.000Z', content: '', tool_calls: [{ name: 'read_file', args: { Path: '/a.js' } }] },
      { step_index: 2, type: 'GENERIC', content: 'Created At: 2027-01-01T10:00:10.000Z\nCompleted At: 2027-01-01T10:01:30.000Z\nfile body' },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2027-01-01T10:01:30.000Z', content: 'Answer 1' },
      { step_index: 4, type: 'USER_INPUT', created_at: '2027-01-01T10:05:00.000Z', content: 'Turn 2' },
      { step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2027-01-01T10:05:05.000Z', content: '', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
      { step_index: 6, type: 'GENERIC', content: 'Created At: 2027-01-01T10:05:05.000Z\nCompleted At: 2027-01-01T10:08:20.000Z\nok' },
      { step_index: 7, type: 'PLANNER_RESPONSE', created_at: '2027-01-01T10:08:20.000Z', content: 'Answer 2' }
    ];
    writeFileSync(join(logDir, 'transcript.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');

    const snap = sessionFileSnapshot(convId, { appDataDir, includeSessions: false });
    const parsed = snap(null);
    assert.equal(parsed.turns.length, 2);
    assert.equal(parsed.turns[0].durationMs, 90_000);
    assert.equal(parsed.turns[1].durationMs, 200_000);
    assert.equal(parsed.telemetry.totalDurationMs, 290_000);

    // Blocker #3 regression: real execution marking Turn 2 running updates telemetry.totalDurationMs
    const runningParsed = snap({ conversationId: convId, status: 2, turnStartStepIndex: 4 });
    assert.equal(runningParsed.turns[1].status, 'running');
    assert.equal(runningParsed.turns[1].durationMs, null);
    assert.equal(runningParsed.telemetry.totalDurationMs, 90_000);

    const empty = parseSessionData('', { appDataDir, strict: true, includeSessions: false });
    assert.equal(empty.telemetry.totalDurationMs, null);
  } finally {
    rmSync(appDataDir, { recursive: true, force: true });
  }
});

test('Issue #830 native-client: stageUpdatesCollapse folds non-latest tail updates and extra transitional lines only after completion while preserving default behavior', () => {
  const service = { forkConversation() {}, sendUserCascadeMessage(payload) { return payload; } };
  const element = { '__reactFiber$fixture': { tag: 10, type: {}, memoizedProps: { value: service }, return: null } };
  const resolve = () => ({ plannerConfig: { noToolExplanation: true }, checkpointConfig: { enabled: true } });

  const leadUpdate = { type: 'step', step: { step: { case: 'plannerResponse', value: { response: '开始检查...' } } } };
  const midTool = { type: 'toolGroup', steps: [] };
  const transitionTail = { type: 'lastTextResponse', step: { step: { case: 'plannerResponse', value: { response: '正在等待测试与静态检查执行完成。' } } } };
  const preFinalTransition = { type: 'step', step: { step: { case: 'plannerResponse', value: { response: '已完成全部校验，下面整理结果。' } } } };
  const finalAnswer = { type: 'lastTextResponse', step: { step: { case: 'plannerResponse', value: { response: '最终回答正文' } } } };
  const artifactTail = { type: 'artifactCard', id: 'art-1' };

  const render = arg => ({
    leadingSteps: arg.leadingSteps || [],
    tailSteps: arg.tailSteps || [],
    body: { type: 'collapsible', isActive: Boolean(arg.activeBody), content: { groups: arg.groups || [] } }
  });

  const context = vm.createContext({
    document: { querySelector: () => element },
    sjc: resolve,
    Yyc: render,
    I: {},
    tc: (_, value) => structuredClone(value),
    Wb: (_, value) => value
  });
  vm.runInContext(clientSrc, context);
  const adapter = context.__agyNativeAdapter;

  adapter.setStageUpdates(true);
  assert.equal(adapter.stageUpdates, true);
  assert.equal(adapter.stageUpdatesCollapse, false);

  // Default behavior (stageUpdatesCollapse=false): non-latest segment keeps its tailSteps untouched
  const nonLatestDefault = context.Yyc({
    isRunning: false,
    isLastTurn: true,
    segment: { isLatest: false },
    leadingSteps: [leadUpdate],
    groups: [midTool],
    tailSteps: [transitionTail]
  });
  assert.equal(nonLatestDefault.leadingSteps.length, 0);
  assert.equal(nonLatestDefault.tailSteps.length, 1);
  assert.equal(nonLatestDefault.tailSteps[0], transitionTail);

  // Enable stageUpdatesCollapse
  adapter.setStageUpdatesCollapse(true);
  assert.equal(adapter.stageUpdatesCollapse, true);

  // While turn is still running, non-latest segment preserves its tail transition and latest stays inline
  const runningNonLatest = context.Yyc({
    isRunning: true,
    isLastTurn: true,
    segment: { isLatest: false },
    leadingSteps: [leadUpdate],
    groups: [midTool],
    tailSteps: [transitionTail]
  });
  assert.equal(runningNonLatest.tailSteps.length, 1);
  assert.equal(runningNonLatest.tailSteps[0], transitionTail);

  const runningLatest = context.Yyc({
    isRunning: true,
    isLastTurn: true,
    segment: { isLatest: true },
    leadingSteps: [leadUpdate],
    groups: [midTool],
    tailSteps: []
  });
  assert.equal(runningLatest.body.type, 'inline');

  // Once turn completes: non-latest segment folds both leading and transitional tail into body groups, preserving non-text tail items
  const completedNonLatest = context.Yyc({
    isRunning: false,
    isLastTurn: true,
    segment: { isLatest: false },
    leadingSteps: [leadUpdate],
    groups: [midTool],
    tailSteps: [transitionTail, artifactTail]
  });
  assert.equal(completedNonLatest.leadingSteps.length, 0);
  assert.deepEqual(Array.from(completedNonLatest.tailSteps), [artifactTail]);
  assert.equal(completedNonLatest.body.defaultExpanded, false);
  assert.deepEqual(Array.from(completedNonLatest.body.content.groups), [leadUpdate, midTool, transitionTail]);

  // Even when a non-latest segment had no leading update, its transitional tail still folds on completion
  const tailOnlyNonLatest = context.Yyc({
    isRunning: false,
    isLastTurn: true,
    segment: { isLatest: false },
    leadingSteps: [],
    groups: [midTool],
    tailSteps: [transitionTail]
  });
  assert.equal(tailOnlyNonLatest.tailSteps.length, 0);
  assert.deepEqual(Array.from(tailOnlyNonLatest.body.content.groups), [midTool, transitionTail]);

  // Latest segment with transitional line + final answer in tailSteps folds only the transitional line
  const completedLatestMultiTail = context.Yyc({
    isRunning: false,
    isLastTurn: true,
    segment: { isLatest: true },
    leadingSteps: [leadUpdate],
    groups: [midTool],
    tailSteps: [preFinalTransition, finalAnswer]
  });
  assert.deepEqual(Array.from(completedLatestMultiTail.tailSteps), [finalAnswer]);
  assert.deepEqual(Array.from(completedLatestMultiTail.body.content.groups), [leadUpdate, midTool, preFinalTransition]);

  // Latest segment with only final answer leaves tailSteps intact
  const completedLatestSingleTail = context.Yyc({
    isRunning: false,
    isLastTurn: true,
    segment: { isLatest: true },
    leadingSteps: [leadUpdate],
    groups: [midTool],
    tailSteps: [finalAnswer]
  });
  assert.deepEqual(Array.from(completedLatestSingleTail.tailSteps), [finalAnswer]);
  assert.deepEqual(Array.from(completedLatestSingleTail.body.content.groups), [leadUpdate, midTool]);

  // Nit regression: undefined tailSteps stays undefined when nothing was folded from tailSteps
  const renderNoTail = arg => ({
    leadingSteps: arg.leadingSteps || [],
    body: { type: 'collapsible', isActive: false, content: { groups: arg.groups || [] } }
  });
  const ctxNoTail = vm.createContext({
    document: { querySelector: () => element },
    sjc: resolve,
    Yyc: renderNoTail,
    I: {},
    tc: (_, value) => structuredClone(value),
    Wb: (_, value) => value
  });
  vm.runInContext(clientSrc, ctxNoTail);
  ctxNoTail.__agyNativeAdapter.setStageUpdates(true);
  ctxNoTail.__agyNativeAdapter.setStageUpdatesCollapse(true);
  const noTailRes = ctxNoTail.Yyc({ isRunning: false, isLastTurn: true, segment: { isLatest: true }, leadingSteps: [leadUpdate], groups: [midTool] });
  assert.equal(noTailRes.tailSteps, undefined);
  ctxNoTail.__agyNativeAdapter.dispose();

  adapter.setStageUpdates(false);
  assert.equal(adapter.stageUpdatesCollapse, false);
  adapter.dispose();
});

test('Issue #830 native-ui: collapses multi-segment turns without reparenting DOM, toggles cleanly, keeps single-segment untouched, and renders Session total time', async () => {
  const html = createEl('html');
  const head = createEl('head');
  const body = createEl('body');
  html.append(head, body);

  // Build multi-segment turn DOM mirroring Issue #830
  const turnContent = createEl('div', { 'data-turn-content': '' });
  const multiResp = createEl('div', { 'data-testid': 'agent-response' });
  const seg1 = createEl('div', { class: 'seg-1' });
  const worked1 = createEl('button', { 'data-testid': 'worked-for-collapsible' });
  const worked1Span = createEl('span', {}, '用时 11分11秒');
  worked1.append(worked1Span);
  seg1.append(worked1);

  const seg2 = createEl('div', { class: 'seg-2' });
  const worked2 = createEl('button', { 'data-testid': 'worked-for-collapsible' });
  worked2.append(createEl('span', {}, '用时 1分'));
  const artifactCard = createEl('div', { 'data-testid': 'artifact-card' }, 'Plan.md');
  const errorAlert = createEl('div', { role: 'alert' }, 'Warning banner');
  const trans2 = createEl('div', { 'data-testid': 'planner-response-text' }, '正在等待测试与静态检查执行完成。');
  seg2.append(worked2, artifactCard, errorAlert, trans2);

  const seg3 = createEl('div', { class: 'seg-3' });
  const worked3 = createEl('button', { 'data-testid': 'worked-for-collapsible' });
  worked3.append(createEl('span', {}, '用时 4分'));
  const trans3 = createEl('div', { 'data-testid': 'planner-response-text' }, '已完成全部校验，下面整理结果。');
  const finalText = createEl('div', { 'data-testid': 'planner-response-text' }, '最终回答正文');
  seg3.append(worked3, trans3, finalText);

  multiResp.append(seg1, seg2, seg3);
  turnContent.append(multiResp);

  // Build plain-final-answer multi-segment turn (Blocker #1: NO planner-response-text/data-markdown-root -> must NOT collapse)
  const plainTurnContent = createEl('div', { 'data-turn-content': '' });
  const plainResp = createEl('div', { 'data-testid': 'agent-response' });
  const plainSeg1 = createEl('div', { class: 'plain-seg-1' });
  const plainW1 = createEl('button', { 'data-testid': 'worked-for-collapsible' });
  plainW1.append(createEl('span', {}, '用时 10秒'));
  plainSeg1.append(plainW1);
  const plainSeg2 = createEl('div', { class: 'plain-seg-2' });
  const plainW2 = createEl('button', { 'data-testid': 'worked-for-collapsible' });
  plainW2.append(createEl('span', {}, '用时 20秒'));
  const plainFinal = createEl('div', { class: 'plain-answer' }, 'Plain text final answer without testid');
  plainSeg2.append(plainW2, plainFinal);
  plainResp.append(plainSeg1, plainSeg2);
  plainTurnContent.append(plainResp);

  // Build single-segment turn DOM (must NOT be unified-collapsed)
  const singleTurnContent = createEl('div', { 'data-turn-content': '' });
  const singleResp = createEl('div', { 'data-testid': 'agent-response' });
  const singleWorked = createEl('button', { 'data-testid': 'worked-for-collapsible' });
  const singleWorkedSpan = createEl('span', {}, 'Worked for 12s');
  singleWorked.append(singleWorkedSpan);
  const singleFinal = createEl('div', { 'data-testid': 'planner-response-text' }, '单段回答');
  singleResp.append(singleWorked, singleFinal);
  singleTurnContent.append(singleResp);

  // Composer card for SessionStatsDetails check
  const composerCard = createEl('div', { class: 'surface-composer-card' });
  const modelTrigger = createEl('button', { 'data-testid': 'model-selector-trigger' });
  composerCard.append(modelTrigger);

  body.append(turnContent, plainTurnContent, singleTurnContent, composerCard);

  const renderedRoots = new Map();
  const React = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat() };
    },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
    useEffect() {},
    useRef(init) { return { current: init }; },
    useId() { return 'id-830'; }
  };

  const sessionState = {
    conversationId: 'conv-830',
    modelName: 'Gemini 4 Neon',
    contextWindow: { usedTokens: 50000, maxTokens: 200000, usedPercent: 25, inputTokens: 40000, cacheReadTokens: 10000, outputTokens: 2000 },
    telemetry: {
      turnCount: 2,
      stepCount: 12,
      totalDurationMs: 1_043_000, // 17m 23s
      modelTimeMs: 180_000,
      toolTimeMs: 65_000,
      avgTtftMs: 420,
      tps: 55.2,
      peakTps: 72.1,
      latestTps: 60.0,
      requestCount: 6,
      errorCount: 0,
      thinkingTokens: 500,
      toolCount: 8,
      totalTokens: 52000,
      inputTokens: 40000,
      cacheReadTokens: 10000,
      outputTokens: 2000,
      cacheHitPercent: 20
    },
    turns: [
      {
        turnNumber: 1,
        status: 'complete',
        stepIndexStart: 1,
        stepIndexEnd: 8,
        durationMs: 1_031_000, // 17m 11s
        completedAtIso: '2027-01-01T10:17:11.000Z',
        toolCallCount: 6,
        toolCalls: []
      },
      {
        turnNumber: 2,
        status: 'complete',
        stepIndexStart: 9,
        stepIndexEnd: 12,
        durationMs: 12_000,
        completedAtIso: '2027-01-01T10:18:00.000Z',
        toolCallCount: 2,
        toolCalls: []
      },
      {
        turnNumber: 3,
        status: 'complete',
        stepIndexStart: 13,
        stepIndexEnd: 16,
        durationMs: 30_000,
        completedAtIso: '2027-01-01T10:19:00.000Z',
        toolCallCount: 1,
        toolCalls: []
      }
    ],
    requests: [],
    errors: []
  };

  let storedSettings = {
    enabled: true,
    language: 'zh-CN',
    timing: true,
    stageUpdates: true,
    stageUpdatesCollapse: true,
    contextRing: true,
    speedStats: true,
    responseBranch: false,
    turnMeta: false
  };
  const adapterCalls = { stageUpdates: null, stageUpdatesCollapse: null };
  let panelEnv = null;

  const document = {
    readyState: 'complete',
    documentElement: html,
    head,
    body,
    title: 'Antigravity',
    createElement: tag => createEl(tag),
    addEventListener() {},
    removeEventListener() {},
    querySelector: sel => html.querySelector(sel),
    querySelectorAll: sel => html.querySelectorAll(sel)
  };

  let observerCb = null;
  const context = vm.createContext({
    document,
    location: { pathname: '/c/conv-830', search: '' },
    getComputedStyle: () => ({ display: 'flex' }),
    AbortController,
    React,
    ReactDOM: {
      createRoot(mount) {
        return {
          render(tree) { renderedRoots.set(mount, renderVNode(tree)); },
          unmount() { renderedRoots.delete(mount); }
        };
      }
    },
    HC: ({ children }) => children,
    IC: ({ children }) => children,
    JC: ({ children, ...props }) => React.createElement('div', props, children),
    KC: ({ children }) => children,
    GC: ({ children }) => children,
    Uy: ({ children, ...props }) => React.createElement('button', props, children),
    dq: ({ name }) => React.createElement('span', {}, name),
    k0: ({ trigger, children }) => React.createElement('div', {}, trigger, children),
    Sy: ({ children, ...props }) => React.createElement('div', { 'data-mock-tooltip': props.id }, children),
    HU: meta => meta?.stepIndex,
    MutationObserver: class { constructor(cb) { observerCb = cb; } observe() {} disconnect() {} },
    __agyInitialSettings: storedSettings,
    __agyNativeAdapter: {
      wrap: x => x,
      installPage: () => true,
      composerCascadeId: () => 'conv-830',
      setEnabled() {},
      setStageUpdates(v) { adapterCalls.stageUpdates = v; },
      setStageUpdatesCollapse(v) { adapterCalls.stageUpdatesCollapse = v; },
      setEfficientIO() {},
      setContextLimit() {},
      setSidebarProjectLimit() {},
      fiber: el => {
        if (el === multiResp) return { memoizedProps: { container: { steps: [{ step: { case: 'userInput' }, metadata: { stepIndex: 1 } }] } }, return: null };
        if (el === singleResp) return { memoizedProps: { container: { steps: [{ step: { case: 'userInput' }, metadata: { stepIndex: 9 } }] } }, return: null };
        if (el === plainResp) return { memoizedProps: { container: { steps: [{ step: { case: 'userInput' }, metadata: { stepIndex: 13 } }] } }, return: null };
        return null;
      }
    },
    __agyPanels: env => { panelEnv = env; return { dispose() {} }; },
    __agyPowertoolsHost: raw => {
      const req = JSON.parse(raw);
      if (req.method === 'settings.set') storedSettings = { ...storedSettings, ...req.settings };
      const res = req.method.startsWith('settings.') ? storedSettings
        : req.method === 'state' ? sessionState
        : {};
      queueMicrotask(() => context.__agyPowertoolsReceive?.(req.id, res));
    },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: (fn, ms = 0) => { if (ms <= 100) fn(); return 1; },
    clearTimeout() {}
  });

  vm.runInContext(uiSrc, context);
  await new Promise(r => setImmediate(r));

  assert.equal(adapterCalls.stageUpdates, true);
  assert.equal(adapterCalls.stageUpdatesCollapse, true);

  // 1. Multi-segment response: unified collapse mounted, pre-final stage nodes hidden without reparenting,
  //    artifact card + alert + final answer ALL kept visible (Blocker #2 regression)
  const stageMounts = multiResp.querySelectorAll('[data-agy-powertools-root="stage-collapse"]');
  assert.equal(stageMounts.length, 1);
  assert.equal(seg1.parentElement, multiResp, 'must never reparent React-owned segment nodes');
  assert.equal(seg2.parentElement, multiResp);
  assert.equal(seg3.parentElement, multiResp);
  assert.equal(seg1.getAttribute('data-agy-stage-collapsed'), 'true');
  assert.equal(seg2.getAttribute('data-agy-stage-collapsed'), null, 'mixed wrapper containing artifact card must not be hidden');
  assert.equal(worked2.getAttribute('data-agy-stage-collapsed'), 'true');
  assert.equal(trans2.getAttribute('data-agy-stage-collapsed'), 'true');
  assert.equal(artifactCard.getAttribute('data-agy-stage-collapsed'), null, 'artifact card before final answer must stay visible');
  assert.equal(errorAlert.getAttribute('data-agy-stage-collapsed'), null, 'error alert before final answer must stay visible');
  assert.equal(worked3.getAttribute('data-agy-stage-collapsed'), 'true');
  assert.equal(trans3.getAttribute('data-agy-stage-collapsed'), 'true');
  assert.equal(finalText.getAttribute('data-agy-stage-collapsed'), null, 'final answer must stay visible');
  assert.equal(worked1Span.textContent, '用时 11分11秒', 'original per-segment label preserved for expansion');

  // Blocker #1 regression: plain final answer without planner-response-text/data-markdown-root must NOT collapse
  assert.equal(plainResp.querySelectorAll('[data-agy-powertools-root="stage-collapse"]').length, 0);
  assert.equal(plainSeg1.getAttribute('data-agy-stage-collapsed'), null);
  assert.equal(plainSeg2.getAttribute('data-agy-stage-collapsed'), null);
  assert.equal(plainFinal.getAttribute('data-agy-stage-collapsed'), null);

  const stageTree = renderedRoots.get(stageMounts[0]);
  const toggleBtn = collectNodes(stageTree, n => n.props?.['data-testid'] === 'agy-stage-unified-toggle')[0];
  assert.ok(toggleBtn);
  assert.equal(toggleBtn.props['aria-expanded'], 'false');
  assert.match(collectText(toggleBtn), /用时 17分11秒/);
  assert.match(collectText(toggleBtn), /3 段进度/);

  // Clicking the unified toggle expands all hidden nodes immediately
  toggleBtn.props.onClick();
  assert.equal(seg1.getAttribute('data-agy-stage-collapsed'), null);
  assert.equal(worked2.getAttribute('data-agy-stage-collapsed'), null);
  assert.equal(trans2.getAttribute('data-agy-stage-collapsed'), null);
  assert.equal(worked3.getAttribute('data-agy-stage-collapsed'), null);
  assert.equal(trans3.getAttribute('data-agy-stage-collapsed'), null);
  const expandedBtn = collectNodes(renderedRoots.get(stageMounts[0]), n => n.props?.['data-testid'] === 'agy-stage-unified-toggle')[0];
  assert.equal(expandedBtn.props['aria-expanded'], 'true');

  // Clicking again collapses them back
  expandedBtn.props.onClick();
  assert.equal(seg1.getAttribute('data-agy-stage-collapsed'), 'true');
  assert.equal(worked2.getAttribute('data-agy-stage-collapsed'), 'true');
  assert.equal(trans3.getAttribute('data-agy-stage-collapsed'), 'true');

  // Blocker #4 regression: replacing seg1 with a new DOM node (same worked trigger count = 3) invalidates cache and collapses replacement
  const seg1Replacement = createEl('div', { class: 'seg-1-replaced' });
  const worked1Replacement = createEl('button', { 'data-testid': 'worked-for-collapsible' });
  worked1Replacement.append(createEl('span', {}, '用时 11分11秒'));
  seg1Replacement.append(worked1Replacement);
  multiResp.insertBefore(seg1Replacement, seg1);
  seg1.remove();
  assert.equal(seg1Replacement.getAttribute('data-agy-stage-collapsed'), null);
  observerCb?.([{ type: 'childList', target: multiResp, addedNodes: [seg1Replacement], removedNodes: [seg1] }]);
  assert.equal(seg1Replacement.getAttribute('data-agy-stage-collapsed'), 'true', 'replaced segment node must be re-collapsed on DOM node identity change');

  // 2. Single-segment response is untouched by unified collapse
  assert.equal(singleResp.querySelectorAll('[data-agy-powertools-root="stage-collapse"]').length, 0);
  assert.equal(singleWorked.getAttribute('data-agy-stage-collapsed'), null);
  assert.equal(singleFinal.getAttribute('data-agy-stage-collapsed'), null);

  // 3. SessionStatsDetails renders 会话总用时 with formatted turn sum (1031s + 12s + 30s = 1073s = 17m 53s) and tooltip
  const ringMount = [...renderedRoots.keys()].find(m => m.dataset?.agyPowertoolsRoot === 'ring');
  assert.ok(ringMount, 'composer ring root mounted');
  const ringTree = renderedRoots.get(ringMount);
  const durationRow = collectNodes(ringTree, n => n.props?.['data-testid'] === 'agy-stats-session-duration-row')[0];
  assert.ok(durationRow, 'session total duration row rendered');
  assert.match(collectText(durationRow), /会话总用时/);
  assert.match(collectText(durationRow), /17分53秒/);
  assert.ok(durationRow.props['data-pt-tip'] && durationRow.props['data-pt-tip'].includes('墙钟耗时'));

  // 4. Fallback when telemetry.totalDurationMs is omitted: sums turns[].durationMs
  delete sessionState.telemetry.totalDurationMs;
  await panelEnv.change({ language: 'en' });
  const enRingTree = renderedRoots.get(ringMount);
  const enDurationRow = collectNodes(enRingTree, n => n.props?.['data-testid'] === 'agy-stats-session-duration-row')[0];
  assert.ok(enDurationRow);
  assert.match(collectText(enDurationRow), /Session total time/);
  assert.match(collectText(enDurationRow), /17m 53s/);
  assert.match(enDurationRow.props['data-pt-tip'], /wall-clock durations/i);

  // Nit regression: NaN durationMs falls back cleanly to Stage updates instead of "Worked for -"
  sessionState.turns[0].durationMs = Number.NaN;
  await panelEnv.change({ language: 'en', timing: false });
  const nanStageTree = renderedRoots.get(multiResp.querySelector('[data-agy-powertools-root="stage-collapse"]'));
  const nanToggleBtn = collectNodes(nanStageTree, n => n.props?.['data-testid'] === 'agy-stage-unified-toggle')[0];
  assert.ok(nanToggleBtn);
  assert.match(collectText(nanToggleBtn), /Stage updates/);
  assert.doesNotMatch(collectText(nanToggleBtn), /Worked for -/);
  sessionState.turns[0].durationMs = 1_031_000;
  await panelEnv.change({ timing: true });

  // 5. Running turn must NOT be collapsed even with >=2 worked triggers
  sessionState.turns[0].status = 'running';
  await panelEnv.change({ timing: false });
  assert.equal(multiResp.querySelectorAll('[data-agy-powertools-root="stage-collapse"]').length, 0);
  assert.equal(seg1Replacement.getAttribute('data-agy-stage-collapsed'), null);
  assert.equal(trans3.getAttribute('data-agy-stage-collapsed'), null);

  // Restoring complete status re-applies unified collapse
  sessionState.turns[0].status = 'complete';
  await panelEnv.change({ timing: true });
  assert.equal(multiResp.querySelectorAll('[data-agy-powertools-root="stage-collapse"]').length, 1);
  assert.equal(seg1Replacement.getAttribute('data-agy-stage-collapsed'), 'true');
  assert.equal(finalText.getAttribute('data-agy-stage-collapsed'), null);

  // 6. Turning off stageUpdatesCollapse restores DOM cleanly
  await panelEnv.change({ stageUpdatesCollapse: false });
  assert.equal(adapterCalls.stageUpdatesCollapse, false);
  assert.equal(multiResp.querySelectorAll('[data-agy-powertools-root="stage-collapse"]').length, 0);
  assert.equal(seg1Replacement.getAttribute('data-agy-stage-collapsed'), null);
  assert.equal(trans3.getAttribute('data-agy-stage-collapsed'), null);

  context.__agyPowertools.dispose();
});

test('Issue #830 panels & i18n: settings includes nested stageUpdatesCollapse toggle and all 13 locales translate cleanly without middle dots', () => {
  assert.match(panelsSrc, /resetKeys:\['stageUpdates','stageUpdatesCollapse',/);
  assert.match(panelsSrc, /subToggle\(\s*'stageUpdatesCollapse'/);

  const labels = [
    ['会话总用时', 'Session total time'],
    [
      '本会话各轮次墙钟耗时之和，包含模型生成、工具执行与后台等待；因并行执行，可能与下方模型/工具用时之和不同。',
      'Sum of wall-clock durations across turns in this session, including model generation, tool execution, and background waits; may differ from model plus tool time when work overlaps.'
    ],
    ['回答结束后统一收起多段进度', 'Collapse multi-segment updates on completion'],
    [
      '开启后在执行过程中保持实时阶段汇报；长回合最终回答完成后，自动将跨段产生的多条用时与过渡文案合并收起为一个总用时折叠入口。',
      'Keep live stage updates while working; once the final answer finishes, fold multi-segment duration rows and transitional lines into one collapsible summary showing total turn time.'
    ],
    ['段进度', 'segments']
  ];

  const document = { nodeType: 9, createTreeWalker: () => ({ nextNode: () => null }), querySelectorAll: () => [] };
  const context = vm.createContext({
    document,
    NodeFilter: { SHOW_TEXT: 4 },
    __agyToZhTw: toZhTw,
    MutationObserver: class { observe() {} disconnect() {} }
  });
  vm.runInContext(i18nSrc, context);

  assert.equal(SUPPORTED_LANGUAGES.length, 13);
  assert.equal(toZhTw('本会话各轮次墙钟耗时之和'), '本會話各輪次牆鐘耗時之和');
  for (const lang of SUPPORTED_LANGUAGES) {
    const pack = context.__agyLocalePack = getLocalePack(lang);
    for (const [zh, en] of labels) {
      const translated = context.__agyI18n.uiText(zh, en, lang);
      assert.ok(translated?.trim(), `${lang}: missing translation for ${en}`);
      assert.doesNotMatch(translated, /[\u00b7\u2022\u2027\u30fb]/u, `${lang}: forbidden middle dot in ${en}`);
      if (pack) {
        assert.ok(pack.uiEntries[en], `${lang}: missing pack entry for ${en}`);
        if (!(lang === 'fr' && en === 'segments')) {
          assert.notEqual(translated, en, `${lang}: untranslated ${en}`);
        }
      }
    }
  }
});
