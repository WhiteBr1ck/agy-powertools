import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { runInNewContext } from 'node:vm';
import {
  computeBacktickSpans,
  expandPromptTokens,
  extractActiveHashTrigger,
  groupPrompts,
  hashPromptText,
  isIndexInsideBackticks,
  listPromptGroups,
  normalizePromptInput,
  normalizeTextForHash,
  sha256Hex
} from '../lib/prompts-helpers.mjs';
import { createPromptsStore } from '../lib/prompts-store.mjs';
import { nativeSource, startNativeIntegration } from '../lib/native-host.mjs';
import { collectPackage } from '../lib/package.mjs';

test('sha256Hex and hashPromptText match node:crypto across UTF-8, CJK, emoji, and CRLF normalization', () => {
  const samples = [
    '',
    'hello world',
    '请审查以下代码的安全性与并发问题 🚀',
    'line1\r\nline2\n\n  '
  ];
  for (const s of samples) {
    const expected = createHash('sha256').update(s, 'utf8').digest('hex');
    assert.equal(sha256Hex(s), expected);
  }
  assert.equal(
    hashPromptText('  hello\r\nworld  '),
    hashPromptText('hello\nworld')
  );
  assert.equal(normalizeTextForHash('a\r\nb\r\n'), 'a\nb');
});

test('normalizePromptInput validates name, group, and content constraints', () => {
  const valid = normalizePromptInput({
    name: '  代码审查  ',
    group: ' 研发 \n 团队 ',
    content: '请检查边界条件\r\n与错误处理'
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.value, {
    name: '代码审查',
    group: '研发 团队',
    content: '请检查边界条件\n与错误处理'
  });

  assert.equal(normalizePromptInput(null).ok, false);
  assert.equal(normalizePromptInput({ name: '', content: 'abc' }).ok, false);
  assert.equal(normalizePromptInput({ name: 'bad name', content: 'abc' }).ok, false);
  assert.equal(normalizePromptInput({ name: 'bad#name', content: 'abc' }).ok, false);
  assert.equal(normalizePromptInput({ name: 'bad`name', content: 'abc' }).ok, false);
  assert.equal(normalizePromptInput({ name: 'bad\nname', content: 'abc' }).ok, false);
  assert.equal(normalizePromptInput({ name: 'ok', content: '   \n  ' }).ok, false);
  assert.equal(normalizePromptInput({ name: 'a'.repeat(81), content: 'ok' }).ok, false);
  assert.equal(normalizePromptInput({ name: 'ok', group: 'g'.repeat(61), content: 'ok' }).ok, false);
});

test('groupPrompts and listPromptGroups aggregate custom groups, place ungrouped last, and filter queries', () => {
  const list = [
    { id: '1', name: 'beta', group: 'Engineering', content: 'Review PR' },
    { id: '2', name: 'alpha', group: '', content: 'General helper' },
    { id: '3', name: 'translate', group: 'Writing', content: 'Translate to Chinese' },
    { id: '4', name: 'arch', group: 'Engineering', content: 'Architecture check' }
  ];
  assert.deepEqual(listPromptGroups(list), ['Engineering', 'Writing']);

  const allGroups = groupPrompts(list, '', '未分组');
  assert.deepEqual(allGroups.map(g => g.label), ['Engineering', 'Writing', '未分组']);
  assert.deepEqual(allGroups[0].prompts.map(p => p.name), ['arch', 'beta']);

  const filtered = groupPrompts(list, 'translate', '未分组');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].label, 'Writing');
  assert.equal(filtered[0].prompts[0].id, '3');
});

test('backtick detection and extractActiveHashTrigger shield inline, double-backtick, unclosed, and fenced blocks', () => {
  const inline = '看看 `#foo` 是否触发';
  assert.equal(isIndexInsideBackticks(inline, inline.indexOf('#foo')), true);
  assert.equal(extractActiveHashTrigger('看看 `#foo'), null);
  assert.equal(extractActiveHashTrigger('看看 ``#foo'), null);
  assert.deepEqual(extractActiveHashTrigger('看看 `#foo` #bar'), {
    start: '看看 `#foo` '.length,
    end: '看看 `#foo` #bar'.length,
    query: 'bar'
  });

  const doubleTicks = '外层 ``包含 `#foo` 的代码`` 后面 #real';
  assert.equal(isIndexInsideBackticks(doubleTicks, doubleTicks.indexOf('#foo')), true);
  assert.equal(isIndexInsideBackticks(doubleTicks, doubleTicks.indexOf('#real')), false);

  const fenced = '```ts\nconst s = "#inside";\n```\n外面 #ok';
  assert.equal(isIndexInsideBackticks(fenced, fenced.indexOf('#inside')), true);
  assert.equal(isIndexInsideBackticks(fenced, fenced.indexOf('#ok')), false);
  assert.equal(extractActiveHashTrigger('```js\n#inside'), null);

  assert.equal(extractActiveHashTrigger('C#'), null);
  assert.equal(extractActiveHashTrigger('issue#12'), null);
  assert.equal(extractActiveHashTrigger('\\#escaped'), null);
  assert.deepEqual(extractActiveHashTrigger('#'), { start: 0, end: 1, query: '' });
  assert.deepEqual(extractActiveHashTrigger('请帮我 (#审查'), { start: 5, end: 8, query: '审查' });
});

test('expandPromptTokens expands valid #names with longest match and skips backticks and partial words', () => {
  const prompts = [
    { id: 'p1', name: '代码', group: '研发', content: '短模板' },
    { id: 'p2', name: '代码审查', group: '研发', content: '请全面审查代码安全性、性能与可维护性。' },
    { id: 'p3', name: 'review', group: 'Eng', content: 'Check edge cases.' }
  ];

  // Longest match wins and preserves trailing user text
  const res1 = expandPromptTokens('#代码审查 请重点看 auth.ts，另外顺便 #review。', prompts);
  assert.equal(res1.changed, true);
  assert.equal(
    res1.expandedText,
    '请全面审查代码安全性、性能与可维护性。 请重点看 auth.ts，另外顺便 Check edge cases.。'
  );
  assert.deepEqual(res1.segments, [
    { kind: 'prompt', id: 'p2', name: '代码审查', group: '研发', contentLength: '请全面审查代码安全性、性能与可维护性。'.length },
    { kind: 'text', text: ' 请重点看 auth.ts，另外顺便 ' },
    { kind: 'prompt', id: 'p3', name: 'review', group: 'Eng', contentLength: 'Check edge cases.'.length },
    { kind: 'text', text: '。' }
  ]);

  // Backticks and partial-word boundaries (including - and _) are untouched
  const prefixPrompts = [
    ...prompts,
    { id: 'p4', name: 'code', group: 'Eng', content: 'SHORT' },
    { id: 'p5', name: 'code-review', group: 'Eng', content: 'LONG-REVIEW' }
  ];
  const literal = '不要展开 `#代码审查` 和 ``#review`` 以及 ```\n#代码\n``` 还有 #代码审查员 和 #review2 和 #review_2 和 #code-';
  const res2 = expandPromptTokens(literal, prefixPrompts);
  assert.equal(res2.changed, false);
  assert.equal(res2.expandedText, literal);
  assert.deepEqual(res2.segments, [{ kind: 'text', text: literal }]);
  const resPrefix = expandPromptTokens('Run #code-review then #code.', prefixPrompts);
  assert.equal(resPrefix.changed, true);
  assert.equal(resPrefix.expandedText, 'Run LONG-REVIEW then SHORT.');

  // Unclosed single backtick on an earlier line should not block expansion on a later line
  const unclosedPrev = '前面有个 stray ` 符号\n#review';
  const spans = computeBacktickSpans(unclosedPrev, { allowUnclosedInline: false });
  assert.equal(spans.length, 0);
  const res3 = expandPromptTokens(unclosedPrev, prompts);
  assert.equal(res3.changed, true);
  assert.equal(res3.expandedText, '前面有个 stray ` 符号\nCheck edge cases.');
});

test('prompts-store persists CRUD operations, rejects duplicate names, and enforces invocation LRU', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-prompts-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = createPromptsStore(dir, { maxPrompts: 10, maxInvocations: 2 });
  assert.deepEqual(store.list(), []);

  const c1 = store.create({ name: '审查', group: '研发', content: '请审查代码' });
  assert.equal(c1.ok, true);
  assert.equal(c1.prompt.name, '审查');

  const dup = store.create({ name: '审查', group: '其他', content: '重复' });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'duplicate-name');

  const c2 = store.create({ name: '翻译', group: '', content: '请翻译为中文' });
  assert.equal(c2.ok, true);
  assert.deepEqual(store.groups(), ['研发']);

  const u1 = store.update(c2.prompt.id, { group: '文档' });
  assert.equal(u1.ok, true);
  assert.deepEqual(store.groups(), ['文档', '研发']);

  // Reload from disk with new store instance
  const reloaded = createPromptsStore(dir, { maxPrompts: 10, maxInvocations: 2 });
  assert.equal(reloaded.list().length, 2);

  // Invocations LRU with cap 2
  const h1 = hashPromptText('one');
  const h2 = hashPromptText('two');
  const h3 = hashPromptText('three');
  const seg = name => [{ kind: 'prompt', id: 'p', name, group: '', contentLength: 3 }];
  assert.equal(reloaded.recordInvocation({ hash: h1, segments: seg('a') }).ok, true);
  assert.equal(reloaded.recordInvocation({ hash: h2, segments: seg('b') }).ok, true);
  assert.equal(reloaded.recordInvocation({ hash: h1, segments: seg('a') }).ok, true); // refresh h1
  assert.equal(reloaded.recordInvocation({ hash: h3, segments: seg('c') }).ok, true); // evicts h2
  const invHashes = reloaded.listInvocations().map(i => i.hash);
  assert.deepEqual(invHashes, [h1, h3]);

  const del = reloaded.remove(c1.prompt.id);
  assert.equal(del.ok, true);
  assert.equal(del.removed, true);
  assert.equal(reloaded.list().length, 1);
});

test('collectPackage includes prompts-helpers.mjs and prompts-store.mjs', () => {
  const bundle = collectPackage('.');
  const paths = new Set(bundle.files.map(f => f.path));
  assert.equal(paths.has('lib/prompts-helpers.mjs'), true);
  assert.equal(paths.has('lib/prompts-store.mjs'), true);
});

test('native-host injects __agyPromptsHelpers and wires prompts.* RPCs with cross-window broadcasts', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-prompts-host-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const portFile = join(dataDir, 'DevToolsActivePort');
  writeFileSync(portFile, '55001');
  const origin = 'https://127.0.0.1:55001';
  const target = { id: 'hub', type: 'page', url: origin, title: 'Antigravity', webSocketDebuggerUrl: 'ws://127.0.0.1:55001/devtools/page/hub' };
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => [target] }));

  // Verify nativeSource injects prompts helpers and initial data
  const injected = nativeSource(origin, [], {
    dataDir,
    settingsObj: { enabled: true, promptManager: true, language: 'zh-CN' },
    prompts: [{ id: 'pm_1', name: 'test', group: 'G', content: 'Hello', createdAt: 1, updatedAt: 1 }],
    promptInvocations: []
  });
  assert.match(injected, /__agyPromptsHelpers=/);
  assert.match(injected, /__agyInitialPrompts=/);

  const replies = new Map();
  const broadcasts = [];
  let receive;
  let reqId = 0;
  const host = startNativeIntegration({
    dataDir,
    portFile,
    wsl: false,
    settings: { get: () => ({ enabled: true, promptManager: true, language: 'zh-CN' }) },
    parseSessionData: () => ({}),
    onStatus() {},
    discover: async () => [],
    connect: async () => ({
      socket: { addEventListener() {}, close() {} },
      onEvent(fn) { receive = fn; },
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Runtime.enable') {
          await receive({
            method: 'Runtime.executionContextCreated',
            params: { context: { id: 1, origin, auxData: { isDefault: true, frameId: 'frame' } } }
          });
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
        if (method === 'Runtime.evaluate' && params.expression.includes('const isHub=')) {
          return { result: { value: { isHub: true } } };
        }
        if (method === 'Runtime.evaluate' && params.expression.startsWith('globalThis.__agyPowertoolsReceive?.(')) {
          runInNewContext(params.expression, {
            __agyPowertoolsReceive: (id, value) => replies.set(id, JSON.parse(JSON.stringify(value)))
          });
        }
        if (method === 'Runtime.evaluate' && (params.expression.startsWith('globalThis.__agyPowertoolsSetPrompts') || params.expression.startsWith('globalThis.__agyPowertoolsAddPromptInvocation'))) {
          broadcasts.push(params.expression);
        }
        return { result: { value: false } };
      }
    })
  });
  t.after(async () => { await host(); });
  await host.ready;

  const callRpc = async (method, payload = {}) => {
    const id = ++reqId;
    await receive({
      method: 'Runtime.bindingCalled',
      params: { name: '__agyPowertoolsHost', executionContextId: 1, payload: JSON.stringify({ ...payload, id, method }) }
    });
    return replies.get(id);
  };

  const created = await callRpc('prompts.create', { prompt: { name: 'review', group: 'Dev', content: 'Review thoroughly' } });
  assert.equal(created.ok, true);
  assert.equal(created.prompts.length, 1);
  assert.ok(broadcasts.some(expr => expr.includes('__agyPowertoolsSetPrompts') && expr.includes('review')));

  const listed = await callRpc('prompts.list');
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.groups, ['Dev']);

  const updated = await callRpc('prompts.update', { promptId: created.prompt.id, prompt: { content: 'Updated body' } });
  assert.equal(updated.ok, true);
  assert.equal(updated.prompt.content, 'Updated body');

  const inv = await callRpc('prompts.recordInvocation', {
    hash: hashPromptText('Updated body'),
    segments: [{ kind: 'prompt', id: created.prompt.id, name: 'review', group: 'Dev', contentLength: 12 }]
  });
  assert.equal(inv.ok, true);
  assert.ok(broadcasts.some(expr => expr.includes('__agyPowertoolsAddPromptInvocation')));

  const deleted = await callRpc('prompts.delete', { promptId: created.prompt.id });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.removed, true);
  assert.equal(deleted.prompts.length, 0);
});

test('native-client intercepts sendUserCascadeMessage to expand #Prompts outside backticks and emit invocation hash', async () => {
  const sentPayloads = [];
  const service = {
    forkConversation() {},
    async sendUserCascadeMessage(payload) {
      sentPayloads.push(payload);
      return payload;
    }
  };
  const anchorEl = {
    '__reactFiber$1': {
      tag: 10,
      memoizedProps: { value: service },
      return: null
    }
  };
  const context = vm.createContext({
    HU: m => m?.sourceTrajectoryStepInfo?.stepIndex,
    document: { querySelector: () => anchorEl },
    __agyPromptsHelpers: { expandPromptTokens, hashPromptText },
    __agyInitialSettings: { enabled: true, promptManager: true },
    __agyInitialPrompts: [
      { id: 'p1', name: '代码审查', group: '研发', content: '请检查安全漏洞与性能瓶颈。' }
    ]
  });
  vm.runInContext(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'), context);

  const adapter = context.__agyNativeAdapter;
  const recorded = [];
  adapter.onPromptInvocation(rec => recorded.push(rec));
  adapter.ensureRequestHook(anchorEl);

  // 1. Valid #Prompt token expands payload and records hash
  await service.sendUserCascadeMessage({
    cascadeId: 'conv-1',
    items: [
      { chunk: { case: 'contextScope', value: { absoluteUri: 'file:///a.ts' } } },
      { chunk: { case: 'text', value: '#代码审查 重点看 auth.ts' } }
    ]
  });
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].items[0].chunk.case, 'contextScope');
  assert.equal(sentPayloads[0].items[1].chunk.value, '请检查安全漏洞与性能瓶颈。 重点看 auth.ts');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].hash, hashPromptText('请检查安全漏洞与性能瓶颈。 重点看 auth.ts'));
  assert.equal(recorded[0].segments[0].kind, 'prompt');
  assert.equal(recorded[0].segments[0].name, '代码审查');

  // 2. Backtick-wrapped #Prompt is NOT expanded and emits no invocation
  await service.sendUserCascadeMessage({
    cascadeId: 'conv-1',
    items: [{ chunk: { case: 'text', value: '请保留 `#代码审查` 字面量' } }]
  });
  assert.equal(sentPayloads[1].items[0].chunk.value, '请保留 `#代码审查` 字面量');
  assert.equal(recorded.length, 1);

  // 3. Disabling promptManager stops expansion
  adapter.setPromptManager(false);
  await service.sendUserCascadeMessage({
    cascadeId: 'conv-1',
    items: [{ chunk: { case: 'text', value: '#代码审查' } }]
  });
  assert.equal(sentPayloads[2].items[0].chunk.value, '#代码审查');

  // 4. hookChatContextSend wraps chatCtx.sendMessage and dispose() restores it; failed revertToIndex emits no invocation
  adapter.setPromptManager(true);
  const chatSent = [];
  let revertShouldFail = true;
  const origChatSend = async payload => { chatSent.push(payload); return payload; };
  const chatCtx = {
    sendMessage: origChatSend,
    stepHandler: {
      async revertToIndex() {
        if (revertShouldFail) throw new Error('revert failed');
      }
    }
  };
  const chatAnchor = {
    '__reactFiber$1': {
      tag: 10,
      memoizedProps: { value: chatCtx },
      return: {
        tag: 10,
        memoizedProps: { value: service },
        return: null
      }
    }
  };
  adapter.ensureRequestHook(chatAnchor);
  assert.notEqual(chatCtx.sendMessage, origChatSend);
  await chatCtx.sendMessage({ cascadeId: 'conv-1', items: [{ chunk: { case: 'text', value: '#代码审查 via ctx' } }] });
  assert.equal(chatSent[0].items[0].chunk.value, '请检查安全漏洞与性能瓶颈。 via ctx');
  assert.equal(recorded.length, 2);

  // Failed revertToIndex during editAndResend must NOT emit a phantom invocation
  const msgEl = {
    '__reactFiber$1': {
      tag: 1,
      memoizedProps: {
        cascadeId: 'conv-1',
        metadata: { sourceTrajectoryStepInfo: { stepIndex: 2 } },
        step: { items: [{ chunk: { case: 'text', value: 'old' } }] }
      },
      return: { tag: 10, memoizedProps: { value: chatCtx }, return: null }
    }
  };
  await assert.rejects(() => adapter.editAndResend(msgEl, '#代码审查 failed'), /revert failed/);
  assert.equal(recorded.length, 2);

  adapter.dispose();
  assert.equal(chatCtx.sendMessage, origChatSend);
  assert.equal(service.sendUserCascadeMessage !== undefined, true);
});

test('native-ui and native-panels render Prompt management tab, toolbar trigger, # trigger (respecting backticks), and compact user bubble pills', async t => {
  const promptsHelpersCode = readFileSync(new URL('../lib/prompts-helpers.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const panelsCode = readFileSync(new URL('../lib/native-panels.js', import.meta.url), 'utf8');
  const uiCode = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');

  const listeners = new Map();
  const makeNode = (tag = 'div') => {
    const attrs = new Map();
    const children = [];
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      children,
      childNodes: children,
      parentElement: null,
      parentNode: null,
      nextSibling: null,
      firstChild: null,
      isConnected: true,
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      toggleAttribute(k, f) { if (f === undefined ? !attrs.has(k) : f) attrs.set(k, ''); else attrs.delete(k); },
      append(...items) {
        for (const it of items) {
          if (typeof it === 'object' && it) {
            it.parentElement = node;
            it.parentNode = node;
            children.push(it);
          }
        }
        node.firstChild = children[0] || null;
      },
      insertBefore(n, before) {
        n.parentElement = node;
        n.parentNode = node;
        n.isConnected = true;
        const idx = before ? children.indexOf(before) : -1;
        if (idx >= 0) children.splice(idx, 0, n);
        else children.push(n);
        for (let i = 0; i < children.length; i++) children[i].nextSibling = children[i + 1] || null;
        node.firstChild = children[0] || null;
        return n;
      },
      remove() {
        node.isConnected = false;
        if (node.parentElement) {
          const i = node.parentElement.children.indexOf(node);
          if (i >= 0) node.parentElement.children.splice(i, 1);
        }
      },
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      matches: () => false,
      contains: other => other === node || children.some(c => c === other || c.contains?.(other)),
      focus() {},
      getBoundingClientRect: () => ({ left: 100, top: 400, bottom: 420, width: 10, height: 18 })
    };
    return node;
  };

  const docEl = makeNode('html');
  const headEl = makeNode('head');
  const bodyEl = makeNode('body');
  const composerCard = makeNode('div');
  const flexParent = makeNode('div');
  const modelTrigger = makeNode('button');
  modelTrigger.textContent = 'Gemini 4 Hydrogen';
  modelTrigger.closest = sel => sel === '.surface-composer-card' ? composerCard : null;
  flexParent.insertBefore(modelTrigger, null);
  composerCard.insertBefore(flexParent, null);

  const editable = makeNode('div');
  const editableText = { nodeType: 3, nodeValue: '#rev', parentElement: editable, parentNode: editable };
  editable.childNodes.push(editableText);
  editable.closest = sel => (sel.includes('[contenteditable="true"]') ? editable : sel.includes('.surface-composer-card') ? composerCard : null);
  composerCard.querySelector = sel => sel.includes('[contenteditable="true"]') ? editable : null;

  const userStep = makeNode('div');
  const userBubble = makeNode('div');
  userStep.querySelector = sel => sel === '[data-testid="user-message-bubble"]' ? userBubble : null;

  const mountedRoots = new Map();
  let installedPageComp = null;
  let selectionTextOffset = 4;
  const selObj = {
    rangeCount: 1,
    isCollapsed: true,
    get focusNode() { return editableText; },
    get focusOffset() { return selectionTextOffset; },
    getRangeAt() {
      return {
        cloneRange() {
          return {
            collapse() {},
            getBoundingClientRect: () => ({ left: 120, top: 400, bottom: 418, width: 1, height: 16 })
          };
        }
      };
    },
    removeAllRanges() {},
    addRange() {}
  };

  let execInserted = '';
  const initialPrompts = [
    { id: 'pm_rev', name: 'review', group: 'Dev', content: 'Full review checklist\nLine 2' }
  ];
  const expandedText = 'Full review checklist\nLine 2 extra note';
  const expandedHash = hashPromptText(expandedText);

  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    AbortController,
    MutationObserver: class { observe() {} disconnect() {} },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    localStorage: {
      getItem: k => k === 'agy_powertools_page_tab' ? 'prompts' : null,
      setItem() {},
      removeItem() {}
    },
    getComputedStyle: () => ({ display: 'flex' }),
    location: { origin: 'https://127.0.0.1:55002', pathname: '/c/conv-ui-1' },
    document: {
      documentElement: docEl,
      head: headEl,
      body: bodyEl,
      hidden: false,
      activeElement: editable,
      createElement: tag => makeNode(tag),
      createRange: () => ({ setStart() {}, setEnd() {}, selectNodeContents() {}, collapse() {} }),
      getSelection: () => selObj,
      execCommand: (_cmd, _ui, val) => { execInserted = val; return true; },
      getElementById: () => null,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type);
        if (arr) {
          const idx = arr.indexOf(fn);
          if (idx >= 0) arr.splice(idx, 1);
        }
      },
      querySelector: () => null,
      querySelectorAll: sel => {
        if (sel === '[data-testid="model-selector-trigger"]') return [modelTrigger];
        if (sel === '[data-testid="user-input-step"]') return [userStep];
        return [];
      }
    },
    React: {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useRef: init => ({ current: init }),
      useCallback: fn => fn,
      useSyncExternalStore: (_sub, getSnap) => getSnap()
    },
    ReactDOM: {
      createPortal: node => node,
      createRoot(mount) {
        const entry = {
          mount,
          tree: null,
          render(tree) { entry.tree = tree; mountedRoots.set(mount.dataset?.agyPowertoolsRoot || mount, entry); },
          unmount() { mountedRoots.delete(mount.dataset?.agyPowertoolsRoot || mount); }
        };
        return entry;
      }
    },
    __agyInitialSettings: { enabled: true, promptManager: true, messageEdit: false, language: 'zh-CN' },
    __agyInitialPrompts: initialPrompts,
    __agyInitialPromptInvocations: [
      {
        hash: expandedHash,
        segments: [
          { kind: 'prompt', id: 'pm_rev', name: 'review', group: 'Dev', contentLength: 28 },
          { kind: 'text', text: ' extra note' }
        ],
        createdAt: 1
      }
    ],
    __agyNativeAdapter: {
      wrap: el => el,
      setEnabled() {},
      setStageUpdates() {},
      setEfficientIO() {},
      setContextLimit() {},
      setSidebarProjectLimit() {},
      setPromptManager() {},
      setPromptsCatalog() {},
      onPromptInvocation() { return () => {}; },
      extractUserItemsText: items => items.filter(i => i?.chunk?.case === 'text').map(i => i.chunk.value).join('\n'),
      userMessage: el => el === userStep ? { cascadeId: 'conv-ui-1', step: { items: [{ chunk: { case: 'text', value: expandedText } }] } } : null,
      composerCascadeId: () => 'conv-ui-1',
      installPage: comp => { installedPageComp = comp; return true; },
      dispose() {}
    },
    __agyPowertoolsHost(raw) {
      const req = JSON.parse(raw);
      queueMicrotask(() => {
        if (req.method === 'settings.get') context.__agyPowertoolsReceive(req.id, { enabled: true, promptManager: true, language: 'zh-CN' });
        else if (req.method === 'state') context.__agyPowertoolsReceive(req.id, { conversationId: 'conv-ui-1', turns: [], contextWindow: {} });
        else context.__agyPowertoolsReceive(req.id, { ok: true });
      });
    },
    uy: ({ children, ...p }) => ({ type: 'button', props: p, children }),
    Uy: ({ children, ...p }) => ({ type: 'button', props: p, children }),
    dq: ({ name }) => ({ type: 'icon', props: { name }, children: [] }),
    UP: ({ label }) => ({ type: 'row', props: { label }, children: [] }),
    VP: ({ title, children }) => ({ type: 'sec', props: { title }, children }),
    XP: () => ({ type: 'switch', props: {}, children: [] }),
    HC: ({ children }) => ({ type: 'popover', props: {}, children }),
    IC: ({ children }) => ({ type: 'trigger', props: {}, children }),
    JC: ({ children }) => ({ type: 'content', props: {}, children }),
    KC: ({ children }) => ({ type: 'k', props: {}, children }),
    GC: ({ children }) => ({ type: 'g', props: {}, children }),
    TP: ({ children }) => ({ type: 'tp', props: {}, children }),
    Sy: ({ children }) => ({ type: 'sy', props: {}, children }),
    kT: ({ children }) => ({ type: 'kt', props: {}, children }),
    lT: ({ children }) => ({ type: 'lt', props: {}, children }),
    mT: ({ children }) => ({ type: 'mt', props: {}, children }),
    nT: ({ children }) => ({ type: 'nt', props: {}, children }),
    B: { createElement: (type, props, ...children) => ({ type, props: props || {}, children }) }
  });

  vm.runInContext(
    `${promptsHelpersCode}\nglobalThis.__agyPromptsHelpers={normalizeTextForHash,sha256Hex,hashPromptText,normalizePromptInput,listPromptGroups,groupPrompts,computeBacktickSpans,isIndexInsideBackticks,extractActiveHashTrigger,findPromptTokenMatches,expandPromptTokens};\n${panelsCode}\n${uiCode}`,
    context
  );
  t.after(() => { context.__agyPowertools?.dispose?.(); });
  await new Promise(r => setTimeout(r, 30));

  // 1. Toolbar trigger button mounted in composer footer row
  const toolbarEntry = mountedRoots.get('prompt-trigger');
  assert.ok(toolbarEntry, 'PromptToolbarButton should mount next to model-selector-trigger');
  const toolbarTree = toolbarEntry.tree.type(toolbarEntry.tree.props);
  assert.equal(toolbarTree.children[0].props['data-testid'], 'agy-prompt-picker-trigger');

  // 2. User bubble matched invocation hash -> hidden native children + capsule rendered
  assert.equal(userBubble.getAttribute('data-agy-prompt-bubble'), 'true');
  const bubbleEntry = mountedRoots.get('prompt-bubble');
  assert.ok(bubbleEntry, 'PromptUserBubble should mount for matched invocation');
  const bubbleTree = bubbleEntry.tree.type(bubbleEntry.tree.props);
  const inlineChildren = bubbleTree.children[0].children.flat().filter(Boolean);
  assert.equal(inlineChildren[0].props['data-testid'], 'agy-prompt-bubble-pill-review');
  assert.equal(inlineChildren[1].children[0], ' extra note');

  // 3. Typing #rev opens hash menu; Enter inserts #review ; typing `#rev keeps hash menu closed
  for (const fn of listeners.get('input') || []) fn({ target: editable });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(mountedRoots.has('prompt-hash-menu'), 'Hash menu should mount on #rev');
  const hashEntry = mountedRoots.get('prompt-hash-menu');
  const hashTree = hashEntry.tree.type(hashEntry.tree.props);
  assert.equal(hashTree.props['data-testid'], 'agy-prompt-hash-menu');

  let prevented = false;
  for (const fn of listeners.get('keydown') || []) {
    fn({ key: 'Enter', target: editable, preventDefault() { prevented = true; }, stopImmediatePropagation() {} });
  }
  assert.equal(prevented, true);
  assert.equal(execInserted, '#review ');

  // Inside backticks: should NOT mount hash menu
  editableText.nodeValue = '`#rev';
  selectionTextOffset = 5;
  for (const fn of listeners.get('input') || []) fn({ target: editable });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(mountedRoots.has('prompt-hash-menu'), false, 'Hash menu must not open inside backticks');

  // 4. ManagementPage exposes 'prompts' tab and renders PromptsPanel when selected
  assert.ok(typeof installedPageComp === 'function', 'installPage should register Page component');
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
    if (pred(node)) out.push(node);
    if (typeof node.type === 'function') return findAll(node.type(node.props), pred, out);
    if (node.props?.children) findAll(node.props.children, pred, out);
    if (node.children) findAll(node.children, pred, out);
    return out;
  };
  const pageTree = installedPageComp();
  const tabHolders = findAll(pageTree, n => Array.isArray(n.props?.items) && n.props?.testId === 'agy-page-tabs');
  assert.ok(tabHolders.length >= 1);
  assert.ok(tabHolders[0].props.items.some(([id]) => id === 'prompts'), 'ManagementPage tabs should include prompts');
  const promptPanels = findAll(pageTree, n => n.props?.['data-testid'] === 'agy-prompts-panel');
  assert.equal(promptPanels.length, 1, 'ManagementPage should render PromptsPanel when prompts tab is active');
  const promptItems = findAll(pageTree, n => n.props?.['data-testid'] === 'agy-prompt-item-pm_rev');
  assert.equal(promptItems.length, 1, 'PromptsPanel should render grouped prompt items');
});

test('new conversation (data=null, no .surface-composer-card) opens # menu, Enter replaces via Lexical le.update, and submit Enter expands #Prompt before send', async t => {
  const promptsHelpersCode = readFileSync(new URL('../lib/prompts-helpers.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const uiCode = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');

  const listeners = new Map();
  const makeNode = (tag = 'div') => {
    const attrs = new Map();
    const children = [];
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      children,
      childNodes: children,
      parentElement: null,
      parentNode: null,
      nextSibling: null,
      firstChild: null,
      isConnected: true,
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      toggleAttribute(k, f) { if (f === undefined ? !attrs.has(k) : f) attrs.set(k, ''); else attrs.delete(k); },
      append(...items) {
        for (const it of items) {
          if (typeof it === 'object' && it) { it.parentElement = node; it.parentNode = node; children.push(it); }
        }
        node.firstChild = children[0] || null;
      },
      insertBefore(n, before) {
        n.parentElement = node; n.parentNode = node; n.isConnected = true;
        const idx = before ? children.indexOf(before) : -1;
        if (idx >= 0) children.splice(idx, 0, n); else children.push(n);
        for (let i = 0; i < children.length; i++) children[i].nextSibling = children[i + 1] || null;
        node.firstChild = children[0] || null;
        return n;
      },
      remove() {
        node.isConnected = false;
        if (node.parentElement) {
          const i = node.parentElement.children.indexOf(node);
          if (i >= 0) node.parentElement.children.splice(i, 1);
        }
      },
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      matches: () => false,
      contains: other => other === node || children.some(c => c === other || c.contains?.(other)),
      focus() {},
      getBoundingClientRect: () => ({ left: 80, top: 380, bottom: 400, width: 10, height: 18 })
    };
    return node;
  };

  let lexicalText = '#rev';
  const makeLexicalTextNode = () => ({
    getType: () => 'text',
    getTextContent: () => lexicalText,
    getKey: () => 't1',
    select(start, end) {
      return {
        insertText(replacement) {
          lexicalText = lexicalText.slice(0, start) + replacement + lexicalText.slice(end);
        }
      };
    }
  });
  const lexicalRoot = {
    getType: () => 'root',
    getChildren: () => [{
      getType: () => 'paragraph',
      getChildren: () => [makeLexicalTextNode()]
    }]
  };
  const lexicalEditor = {
    getEditorState: () => ({ _nodeMap: new Map([['root', lexicalRoot]]) }),
    update(fn) { fn(); }
  };

  const docEl = makeNode('html');
  const headEl = makeNode('head');
  const bodyEl = makeNode('body');
  const inputBox = makeNode('div');
  const editable = makeNode('div');
  editable.__lexicalEditor = lexicalEditor;
  const editableText = { nodeType: 3, get nodeValue() { return lexicalText; }, parentElement: editable, parentNode: editable };
  editable.childNodes.push(editableText);
  // New conversation: only [data-testid="agent-input-box"], NO .surface-composer-card
  editable.closest = sel => sel.includes('[contenteditable="true"]') ? editable : (sel.includes('[data-testid="agent-input-box"]') ? inputBox : null);

  let caretOffset = 4;
  const selObj = {
    rangeCount: 1,
    isCollapsed: true,
    get focusNode() { return editableText; },
    get focusOffset() { return caretOffset; },
    getRangeAt: () => ({ cloneRange: () => ({ collapse() {}, getBoundingClientRect: () => ({ left: 90, top: 380, bottom: 398, width: 1, height: 16 }) }) }),
    removeAllRanges() {},
    addRange() {}
  };

  const mountedRoots = new Map();
  const rpcCalls = [];
  const markedHashes = [];

  const context = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, AbortController,
    MutationObserver: class { observe() {} disconnect() {} },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    getComputedStyle: () => ({ display: 'flex' }),
    location: { origin: 'https://127.0.0.1:55003', pathname: '/' },
    document: {
      documentElement: docEl,
      head: headEl,
      body: bodyEl,
      hidden: false,
      activeElement: editable,
      createElement: tag => makeNode(tag),
      createRange: () => ({ setStart() {}, setEnd() {}, selectNodeContents() {}, collapse() {} }),
      getSelection: () => selObj,
      getElementById: () => null,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => []
    },
    React: {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useRef: init => ({ current: init }),
      useCallback: fn => fn,
      useSyncExternalStore: (_sub, getSnap) => getSnap()
    },
    ReactDOM: {
      createPortal: node => node,
      createRoot(mount) {
        const entry = {
          mount,
          tree: null,
          render(tree) { entry.tree = tree; mountedRoots.set(mount.dataset?.agyPowertoolsRoot || mount, entry); },
          unmount() { mountedRoots.delete(mount.dataset?.agyPowertoolsRoot || mount); }
        };
        return entry;
      }
    },
    __agyInitialSettings: { enabled: true, promptManager: true, language: 'zh-CN' },
    __agyInitialPrompts: [{ id: 'pm_1', name: 'review', group: 'Dev', content: 'Detailed review instructions' }],
    __agyInitialPromptInvocations: [],
    __agyNativeAdapter: {
      wrap: el => el,
      setEnabled() {}, setStageUpdates() {}, setEfficientIO() {}, setContextLimit() {}, setSidebarProjectLimit() {},
      setPromptManager() {}, setPromptsCatalog() {}, onPromptInvocation() { return () => {}; },
      markExpandedPromptHash: h => markedHashes.push(h),
      extractUserItemsText: () => '',
      userMessage: () => null,
      composerCascadeId: () => '',
      installPage: () => true,
      dispose() {}
    },
    __agyPowertoolsHost(raw) {
      const req = JSON.parse(raw);
      rpcCalls.push(req);
      queueMicrotask(() => {
        if (typeof context.__agyPowertoolsReceive !== 'function') return;
        if (req.method === 'settings.get') context.__agyPowertoolsReceive(req.id, { enabled: true, promptManager: true, language: 'zh-CN' });
        else if (req.method === 'state') context.__agyPowertoolsReceive(req.id, null);
        else if (req.method === 'prompts.list') context.__agyPowertoolsReceive(req.id, { prompts: context.__agyInitialPrompts, invocations: context.__agyInitialPromptInvocations });
        else context.__agyPowertoolsReceive(req.id, { ok: true });
      });
    },
    uy: ({ children, ...p }) => ({ type: 'button', props: p, children }),
    Uy: ({ children, ...p }) => ({ type: 'button', props: p, children }),
    dq: ({ name }) => ({ type: 'icon', props: { name }, children: [] }),
    UP: ({ label }) => ({ type: 'row', props: { label }, children: [] }),
    VP: ({ title, children }) => ({ type: 'sec', props: { title }, children }),
    XP: () => ({ type: 'switch', props: {}, children: [] }),
    HC: ({ children }) => ({ type: 'popover', props: {}, children }),
    IC: ({ children }) => ({ type: 'trigger', props: {}, children }),
    JC: ({ children }) => ({ type: 'content', props: {}, children }),
    KC: ({ children }) => ({ type: 'k', props: {}, children }),
    GC: ({ children }) => ({ type: 'g', props: {}, children }),
    TP: ({ children }) => ({ type: 'tp', props: {}, children }),
    Sy: ({ children }) => ({ type: 'sy', props: {}, children }),
    kT: ({ children }) => ({ type: 'kt', props: {}, children }),
    lT: ({ children }) => ({ type: 'lt', props: {}, children }),
    mT: ({ children }) => ({ type: 'mt', props: {}, children }),
    nT: ({ children }) => ({ type: 'nt', props: {}, children }),
    B: { createElement: (type, props, ...children) => ({ type, props: props || {}, children }) }
  });

  vm.runInContext(
    `${promptsHelpersCode}\nglobalThis.__agyPromptsHelpers={normalizeTextForHash,sha256Hex,hashPromptText,normalizePromptInput,listPromptGroups,groupPrompts,computeBacktickSpans,isIndexInsideBackticks,extractActiveHashTrigger,findPromptTokenMatches,expandPromptTokens};\n${uiCode}`,
    context
  );
  t.after(() => { context.__agyPowertools?.dispose?.(); });
  await new Promise(r => setTimeout(r, 30));

  // 1. Typing #rev in brand-new conversation (data === null, no .surface-composer-card) opens hash menu
  for (const fn of listeners.get('input') || []) fn({ target: editable });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(mountedRoots.has('prompt-hash-menu'), true, 'Hash menu must open in new conversation without data or .surface-composer-card');

  // 2. Pressing Enter replaces #rev -> #review  directly in Lexical state
  let prevented = false;
  for (const fn of listeners.get('keydown') || []) {
    fn({ key: 'Enter', target: editable, preventDefault() { prevented = true; }, stopImmediatePropagation() {} });
  }
  assert.equal(prevented, true);
  assert.equal(lexicalText, '#review ');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(mountedRoots.has('prompt-hash-menu'), false);

  // 3. User finishes typing extra text and presses Enter to send -> capture-phase expands Lexical before native submit
  lexicalText = '#review check auth.ts';
  caretOffset = lexicalText.length;
  let submitPrevented = false;
  for (const fn of listeners.get('keydown') || []) {
    fn({ key: 'Enter', target: editable, preventDefault() { submitPrevented = true; }, stopImmediatePropagation() {} });
  }
  assert.equal(submitPrevented, false, 'Submit Enter must NOT be prevented so native Antigravity sends it');
  assert.equal(lexicalText, 'Detailed review instructions check auth.ts');
  assert.equal(markedHashes[0], hashPromptText('Detailed review instructions check auth.ts'));
  assert.ok(rpcCalls.some(r => r.method === 'prompts.recordInvocation' && r.hash === markedHashes[0]));
});

test('Prompt composer renders styled Lexical token chips like skills and expands both chips and plain #tokens on submit', async t => {
  const promptsHelpersCode = readFileSync(new URL('../lib/prompts-helpers.mjs', import.meta.url), 'utf8').replaceAll('export function', 'function');
  const uiCode = readFileSync(new URL('../lib/native-ui.js', import.meta.url), 'utf8');

  const listeners = new Map();
  let injectedCss = '';
  const makeEl = tag => {
    const attrs = new Map();
    const childNodes = [];
    const el = {
      nodeType: 1,
      tagName: String(tag || 'DIV').toUpperCase(),
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      isConnected: true,
      childNodes,
      children: childNodes,
      get firstChild() { return childNodes[0] || null; },
      get nextSibling() { return null; },
      set textContent(v) { injectedCss = String(v || ''); },
      get textContent() { return injectedCss; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      toggleAttribute(k, f) { if (f === undefined ? !attrs.has(k) : f) attrs.set(k, ''); else attrs.delete(k); },
      appendChild(c) { c.parentElement = el; c.parentNode = el; childNodes.push(c); return c; },
      append(...nodes) { for (const c of nodes) if (c && typeof c === 'object') el.appendChild(c); },
      insertBefore(c, before) {
        c.parentElement = el;
        c.parentNode = el;
        const idx = before ? childNodes.indexOf(before) : -1;
        if (idx >= 0) childNodes.splice(idx, 0, c);
        else childNodes.push(c);
        return c;
      },
      remove() {
        const p = el.parentElement;
        if (!p) return;
        const idx = p.childNodes.indexOf(el);
        if (idx >= 0) p.childNodes.splice(idx, 1);
      },
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      matches: () => false,
      contains: other => other === el || childNodes.some(c => c === other || c.contains?.(other)),
      focus() {},
      getBoundingClientRect: () => ({ left: 80, top: 380, bottom: 400, width: 10, height: 18 })
    };
    return el;
  };

  let caretOffset = 4;
  let activeLexicalDepth = 0;
  const requireLexicalContext = method => {
    if (activeLexicalDepth <= 0) throw new Error(`Lexical error: ${method} called outside editor.read() or editor.update()`);
  };
  const paragraphNodes = [];
  const makeLexicalText = (initialText, mode = 'normal', style = '') => {
    const node = {
      __type: 'text',
      __text: initialText,
      __mode: mode,
      __style: style,
      __key: `k_${Math.random().toString(36).slice(2, 8)}`,
      getType: () => 'text',
      getKey: () => node.__key,
      getTextContent() { requireLexicalContext('getTextContent'); return node.__text; },
      setTextContent(next) { node.__text = String(next); },
      getStyle() { requireLexicalContext('getStyle'); return node.__style; },
      setStyle(next) { node.__style = String(next || ''); },
      getMode() { requireLexicalContext('getMode'); return node.__mode; },
      setMode(next) { node.__mode = next; },
      getNextSibling() {
        const idx = paragraphNodes.indexOf(node);
        return idx >= 0 && idx + 1 < paragraphNodes.length ? paragraphNodes[idx + 1] : null;
      },
      splitText(...offsets) {
        const origText = node.__text;
        const sorted = [...new Set(offsets.filter(n => Number.isInteger(n) && n > 0 && n < origText.length))].sort((a, b) => a - b);
        const pts = [0, ...sorted, origText.length];
        const idx = paragraphNodes.indexOf(node);
        const pieces = [];
        for (let i = 0; i < pts.length - 1; i++) {
          const slice = origText.slice(pts[i], pts[i + 1]);
          if (i === 0) {
            node.__text = slice;
            pieces.push(node);
          } else {
            pieces.push(makeLexicalText(slice, node.__mode, node.__style));
          }
        }
        if (idx >= 0 && pieces.length > 1) {
          paragraphNodes.splice(idx + 1, 0, ...pieces.slice(1));
        }
        return pieces;
      },
      select(start, end) {
        return {
          focus: {
            set(endKey, endLocal) {
              const sIdx = paragraphNodes.indexOf(node);
              const eIdx = paragraphNodes.findIndex(n => n.__key === endKey);
              return { sIdx, eIdx, endLocal };
            }
          },
          insertText(replacement) {
            if (start === end && replacement === '') return;
            node.__text = node.__text.slice(0, start) + replacement + node.__text.slice(end);
            let abs = 0;
            for (const n of paragraphNodes) {
              if (n === node) break;
              abs += n.__text.length;
            }
            caretOffset = abs + start + replacement.length;
          }
        };
      },
      selectNext() {
        let abs = 0;
        for (const n of paragraphNodes) {
          abs += n.__text.length;
          if (n === node) break;
        }
        caretOffset = abs;
      }
    };
    return node;
  };

  paragraphNodes.push(makeLexicalText('#rev'));
  const paragraph = { getType: () => 'paragraph', getChildren() { requireLexicalContext('getChildren'); return paragraphNodes; } };
  const lexicalRoot = {
    getType: () => 'root',
    getChildren() { requireLexicalContext('getChildren'); return [paragraph]; },
    selectEnd() {
      const last = paragraphNodes[paragraphNodes.length - 1] || (() => {
        const created = makeLexicalText('');
        paragraphNodes.push(created);
        return created;
      })();
      return last.select(last.__text.length, last.__text.length);
    }
  };
  const updateListeners = new Set();
  const keyToSpan = new Map();
  const editable = makeEl('div');
  const syncMockDomSpans = () => {
    for (const n of paragraphNodes) {
      if (!keyToSpan.has(n.__key)) keyToSpan.set(n.__key, makeEl('span'));
    }
  };
  syncMockDomSpans();
  const makeEditorState = () => ({
    _nodeMap: new Map([['root', lexicalRoot]]),
    read(fn) {
      activeLexicalDepth++;
      try { return fn(); } finally { activeLexicalDepth--; }
    }
  });
  let stripNodeStylesInTransform = false;
  const lexicalEditor = {
    getRootElement: () => editable,
    getElementByKey: key => keyToSpan.get(key) || null,
    registerUpdateListener(fn) { updateListeners.add(fn); return () => updateListeners.delete(fn); },
    getEditorState: () => makeEditorState(),
    update(fn) {
      activeLexicalDepth++;
      try {
        fn();
        if (stripNodeStylesInTransform) {
          for (const n of paragraphNodes) n.__style = '';
        }
      } finally {
        activeLexicalDepth--;
      }
      syncMockDomSpans();
      const st = makeEditorState();
      for (const fnListener of updateListeners) fnListener({ editorState: st });
    }
  };

  const docEl = makeEl('html');
  const headEl = makeEl('head');
  const bodyEl = makeEl('body');
  const inputBox = makeEl('div');
  editable.__lexicalEditor = lexicalEditor;
  editable.querySelectorAll = sel => sel.includes('[data-agy-prompt-chip]')
    ? [...keyToSpan.values()].filter(s => s.getAttribute('data-agy-prompt-chip') === 'true')
    : [];
  const domTextProxy = {
    nodeType: 3,
    get nodeValue() { return paragraphNodes.map(n => n.__text).join(''); },
    parentElement: editable,
    parentNode: editable
  };
  editable.childNodes.push(domTextProxy);
  editable.closest = sel => sel.includes('[contenteditable="true"]') ? editable : (sel.includes('[data-testid="agent-input-box"]') ? inputBox : null);

  const selObj = {
    rangeCount: 1,
    isCollapsed: true,
    get focusNode() { return domTextProxy; },
    get focusOffset() { return caretOffset; },
    getRangeAt: () => ({ cloneRange: () => ({ collapse() {}, getBoundingClientRect: () => ({ left: 90, top: 380, bottom: 398, width: 1, height: 16 }) }) }),
    removeAllRanges() {},
    addRange() {}
  };

  const hiddenListbox = makeEl('div');
  hiddenListbox.setAttribute('aria-hidden', 'true');
  hiddenListbox.getBoundingClientRect = () => ({ left: 0, top: 0, bottom: 0, width: 0, height: 0 });
  const sendButton = makeEl('button');
  sendButton.setAttribute('aria-label', 'Send');
  sendButton.matches = sel => /aria-label\*="Send"/i.test(sel);
  sendButton.closest = sel => sel.includes('button') ? sendButton : (sel.includes('[data-testid="agent-input-box"]') ? inputBox : null);
  inputBox.querySelector = sel => sel.includes('[contenteditable="true"]') ? editable : null;
  const markedHashes = [];
  const rpcCalls = [];
  let docMutationCb = null;
  const outsideSubmitBtn = makeEl('button');
  outsideSubmitBtn.setAttribute('type', 'submit');
  outsideSubmitBtn.matches = sel => /type="submit"/.test(sel);
  outsideSubmitBtn.closest = sel => sel.includes('button') ? outsideSubmitBtn : null;
  const userStepEl = makeEl('div');
  const userBubbleEl = makeEl('div');
  const userCopyBtn = makeEl('button');
  userCopyBtn.setAttribute('aria-label', '复制');
  userCopyBtn.closest = sel => (sel.includes('cascade-system-message-toolbar') || sel.includes('agy-prompt-user-bubble') || sel.includes('agy-editor-slot'))
    ? null
    : (sel.includes('user-input-step') ? userStepEl : (sel.includes('button') ? userCopyBtn : null));
  userBubbleEl.matches = sel => sel.includes('user-message-bubble');
  userStepEl.matches = sel => sel.includes('user-input-step');
  userStepEl.querySelector = sel => sel.includes('user-message-bubble') ? userBubbleEl : null;
  let userStepMounted = false;
  const copiedValues = [];
  const clipboard = { writeText: async text => { copiedValues.push(text); } };
  const context = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, AbortController,
    navigator: { clipboard },
    MutationObserver: class {
      constructor(cb) { docMutationCb = cb; }
      observe() {}
      disconnect() {}
    },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    getComputedStyle: () => ({ display: 'flex' }),
    location: { origin: 'https://127.0.0.1:55003', pathname: '/' },
    document: {
      documentElement: docEl, head: headEl, body: bodyEl, hidden: false, activeElement: editable,
      createElement: tag => makeEl(tag),
      createRange: () => ({ setStart() {}, setEnd() {}, selectNodeContents() {}, collapse() {} }),
      getSelection: () => selObj,
      getElementById: () => null,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: sel => sel.includes('[data-agy-prompt-chip]')
        ? [...keyToSpan.values()].filter(s => s.getAttribute('data-agy-prompt-chip') === 'true')
        : (sel.includes('[role="listbox"]')
          ? [hiddenListbox]
          : (userStepMounted && sel.includes('[data-testid="user-input-step"]') ? [userStepEl] : []))
    },
    React: {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useRef: init => ({ current: init }),
      useCallback: fn => fn,
      useSyncExternalStore: (_sub, getSnap) => getSnap()
    },
    ReactDOM: {
      createPortal: node => node,
      createRoot: mount => ({
        render() { mount._rendered = true; },
        unmount() {}
      })
    },
    __agyInitialSettings: { enabled: true, promptManager: true, language: 'zh-CN' },
    __agyInitialPrompts: [
      { id: 'pm_1', name: 'review', group: 'Dev', content: 'Detailed review instructions' },
      { id: 'pm_2', name: '代码审查', group: '开发', content: '用 subagent 做代码审查并优化' },
      { id: 'pm_3', name: 'code', group: 'Other', content: 'Short code prompt' },
      { id: 'pm_4', name: 'code-review', group: 'Other', content: 'Full code-review prompt' }
    ],
    __agyInitialPromptInvocations: [],
    __agyNativeAdapter: {
      wrap: el => el,
      setEnabled() {}, setStageUpdates() {}, setEfficientIO() {}, setContextLimit() {}, setSidebarProjectLimit() {},
      setPromptManager() {}, setPromptsCatalog() {}, onPromptInvocation() { return () => {}; },
      markExpandedPromptHash: h => markedHashes.push(h),
      extractUserItemsText: items => items.map(it => it.chunk?.value).filter(v => typeof v === 'string').join('\n'),
      userMessage: el => el === userStepEl
        ? {
            cascadeId: 'c_1',
            metadata: {},
            step: {
              items: [
                { item: { case: 'contextScope', value: { scopeItem: { case: 'file', value: { absoluteUri: 'file:///proj/src/auth.ts' } } } } },
                { chunk: { case: 'text', value: '用 subagent 做代码审查并优化 test' } }
              ]
            }
          }
        : null,
      composerCascadeId: () => '',
      installPage: () => true,
      dispose() {}
    },
    __agyPowertoolsHost(raw) {
      const req = JSON.parse(raw);
      rpcCalls.push(req);
      queueMicrotask(() => {
        if (typeof context.__agyPowertoolsReceive !== 'function') return;
        if (req.method === 'settings.get') context.__agyPowertoolsReceive(req.id, { enabled: true, promptManager: true, language: 'zh-CN' });
        else if (req.method === 'state') context.__agyPowertoolsReceive(req.id, null);
        else if (req.method === 'prompts.list') context.__agyPowertoolsReceive(req.id, { prompts: context.__agyInitialPrompts, invocations: context.__agyInitialPromptInvocations });
        else context.__agyPowertoolsReceive(req.id, { ok: true });
      });
    },
    uy: ({ children, ...p }) => ({ type: 'button', props: p, children }),
    Uy: ({ children, ...p }) => ({ type: 'button', props: p, children }),
    dq: ({ name }) => ({ type: 'icon', props: { name }, children: [] }),
    UP: ({ label }) => ({ type: 'row', props: { label }, children: [] }),
    VP: ({ title, children }) => ({ type: 'sec', props: { title }, children }),
    XP: () => ({ type: 'switch', props: {}, children: [] }),
    HC: ({ children }) => ({ type: 'popover', props: {}, children }),
    IC: ({ children }) => ({ type: 'trigger', props: {}, children }),
    JC: ({ children }) => ({ type: 'content', props: {}, children }),
    KC: ({ children }) => ({ type: 'k', props: {}, children }),
    GC: ({ children }) => ({ type: 'g', props: {}, children }),
    TP: ({ children }) => ({ type: 'tp', props: {}, children }),
    Sy: ({ children }) => ({ type: 'sy', props: {}, children }),
    kT: ({ children }) => ({ type: 'kt', props: {}, children }),
    lT: ({ children }) => ({ type: 'lt', props: {}, children }),
    mT: ({ children }) => ({ type: 'mt', props: {}, children }),
    nT: ({ children }) => ({ type: 'nt', props: {}, children }),
    B: { createElement: (type, props, ...children) => ({ type, props: props || {}, children }) }
  });

  vm.runInContext(
    `${promptsHelpersCode}\nglobalThis.__agyPromptsHelpers={normalizeTextForHash,sha256Hex,hashPromptText,normalizePromptInput,listPromptGroups,groupPrompts,computeBacktickSpans,isIndexInsideBackticks,extractActiveHashTrigger,findPromptTokenMatches,expandPromptTokens};\n${uiCode}`,
    context
  );
  t.after(() => { context.__agyPowertools?.dispose?.(); });
  await new Promise(r => setTimeout(r, 30));

  assert.match(injectedCss, /\[data-agy-prompt-chip="true"\]/);
  assert.match(injectedCss, /::before\{/);

  // 1. Trigger #rev -> press Enter -> turns into token chip "review" (no '#') + trailing space node
  for (const fn of listeners.get('input') || []) fn({ target: editable });
  for (const fn of listeners.get('keydown') || []) fn({ key: 'Enter', target: editable, preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(paragraphNodes[0].__text, 'review');
  assert.equal(paragraphNodes[0].__mode, 'token');
  assert.match(paragraphNodes[0].__style, /--agy-prompt-chip:1/);
  assert.match(paragraphNodes[0].__style, /color:rgb\(96, 165, 250\)/);
  assert.equal(keyToSpan.get(paragraphNodes[0].__key).getAttribute('data-agy-prompt-chip'), 'true');
  assert.equal(paragraphNodes[1].__text, ' ');
  assert.equal(paragraphNodes[1].__mode, 'normal');

  // 2. Typing `#代码审查 ` with trailing space auto-converts into a styled token chip even if a host transform strips node.__style, while backtick-wrapped `#review` stays plain text
  stripNodeStylesInTransform = true;
  paragraphNodes[1].__text = ' #代码审查 and `#review` ';
  caretOffset = paragraphNodes.map(n => n.__text).join('').length;
  for (const fn of listeners.get('input') || []) fn({ target: editable });
  const zhChip = paragraphNodes.find(n => n.__text === '代码审查' && n.__mode === 'token');
  assert.ok(zhChip);
  assert.equal(zhChip.__style, '', 'Simulated host transform wiped node.__style');
  assert.equal(keyToSpan.get(zhChip.__key).getAttribute('data-agy-prompt-chip'), 'true');
  assert.ok(!paragraphNodes.some(n => n.__text === 'review' && n.__mode === 'token' && n !== paragraphNodes[0]));

  // 3. Submit via Enter even with a hidden [role="listbox"] in DOM -> expands both styled chips and resets chip style/mode; backticked `#review` remains literal
  for (const fn of listeners.get('keydown') || []) fn({ key: 'Enter', target: editable, preventDefault() {}, stopImmediatePropagation() {} });
  const finalSent = paragraphNodes.map(n => n.__text).join('');
  assert.equal(finalSent, 'Detailed review instructions 用 subagent 做代码审查并优化 and `#review` ');
  assert.ok(paragraphNodes.every(n => !n.__style.includes('--agy-prompt-chip')));
  assert.ok(paragraphNodes.every(n => n.__mode === 'normal'));
  assert.equal(editable.querySelectorAll('[data-agy-prompt-chip]').length, 0);
  assert.equal(markedHashes[0], hashPromptText(finalSent));
  assert.ok(rpcCalls.some(r => r.method === 'prompts.recordInvocation' && r.hash === markedHashes[0]));

  // 4. Clicking Send button with aria-label="Send" also expands styled chip before send
  paragraphNodes.splice(0, paragraphNodes.length, makeLexicalText('#代码审查 test'));
  caretOffset = paragraphNodes[0].__text.length;
  for (const fn of listeners.get('input') || []) fn({ target: editable });
  for (const fn of listeners.get('click') || []) fn({ target: sendButton });
  assert.equal(paragraphNodes.map(n => n.__text).join(''), '用 subagent 做代码审查并优化 test');

  // 5. Newly inserted user-input-step during active scroll gets data-agy-prompt-bubble="true" synchronously inside MutationObserver (no 80ms/220ms flash) and renders @auth.ts from scopeItem
  let renderedBubbleTree = null;
  userBubbleEl.childNodes.length = 0;
  for (const fn of listeners.get('scroll') || []) fn({});
  userStepMounted = true;
  context.ReactDOM.createRoot = mount => ({
    render(tree) { mount._rendered = true; renderedBubbleTree = tree; },
    unmount() {}
  });
  docMutationCb([{ type: 'childList', target: bodyEl, addedNodes: [userStepEl], removedNodes: [] }]);
  assert.equal(userBubbleEl.getAttribute('data-agy-prompt-bubble'), 'true');
  const bubbleRoot = userBubbleEl.childNodes.find(c => c.dataset?.agyPowertoolsRoot === 'prompt-bubble');
  assert.ok(bubbleRoot && bubbleRoot._rendered);
  const renderNodeText = n => !n || typeof n === 'string' ? String(n || '') : (Array.isArray(n) ? n.map(renderNodeText).join('') : (n.children || []).map(renderNodeText).join(''));
  assert.match(JSON.stringify(renderedBubbleTree), /auth\.ts/);
  assert.match(uiCode, /\.agy-prompt-bubble-inline\{display:block;/);

  // 5a. Expanding a prompt pill previews ONLY that prompt's own original content (excluding trailing message text)
  {
    const origUseState = context.React.useState;
    let bubbleState = undefined;
    context.React.useState = init => {
      if (bubbleState === undefined) bubbleState = typeof init === 'function' ? init() : init;
      return [bubbleState, updater => { bubbleState = typeof updater === 'function' ? updater(bubbleState) : updater; }];
    };
    try {
      const renderFn = () => {
        const el = typeof renderedBubbleTree === 'function' ? renderedBubbleTree() : renderedBubbleTree;
        return typeof el.type === 'function' ? el.type(el.props) : el;
      };
      const findNode = (node, pred) => {
        if (!node || typeof node !== 'object') return null;
        if (pred(node)) return node;
        for (const ch of (Array.isArray(node.children) ? node.children : [])) {
          const hit = findNode(ch, pred);
          if (hit) return hit;
        }
        return null;
      };
      const collapsedTree = renderFn();
      const pillBtn = findNode(collapsedTree, n => n.props?.['data-testid'] === 'agy-prompt-bubble-pill-代码审查');
      assert.ok(pillBtn);
      pillBtn.props.onClick({ stopPropagation() {} });
      const expandedTree = renderFn();
      const previewBox = findNode(expandedTree, n => n.props?.['data-testid'] === 'agy-prompt-bubble-preview');
      assert.ok(previewBox);
      assert.equal(renderNodeText(previewBox), '用 subagent 做代码审查并优化');
    } finally {
      context.React.useState = origUseState;
    }
  }

  // 5b. Clicking Copy button in user-input-step copies collapsed `#name` form instead of expanded prompt text
  for (const fn of listeners.get('click') || []) fn({ target: userCopyBtn });
  await clipboard.writeText('用 subagent 做代码审查并优化 test');
  assert.deepEqual(copiedValues, ['#代码审查 test']);
  // Also test copy-event fallback (execCommand('copy')) and ensure unrelated copy is untouched
  for (const fn of listeners.get('click') || []) fn({ target: userCopyBtn });
  let copyEventText = '';
  let copyPrevented = false;
  for (const fn of listeners.get('copy') || []) {
    fn({
      clipboardData: { setData: (_t, v) => { copyEventText = v; } },
      preventDefault() { copyPrevented = true; }
    });
  }
  assert.equal(copyPrevented, true);
  assert.equal(copyEventText, '#代码审查 test');
  await clipboard.writeText('unrelated clipboard text');
  assert.deepEqual(copiedValues, ['#代码审查 test', 'unrelated clipboard text']);

  // 6. Prefix typing `#code-` does not prematurely chip `#code`, so `#code-review` can be typed manually
  paragraphNodes.splice(0, paragraphNodes.length, makeLexicalText('#code-'));
  caretOffset = 6;
  for (const fn of listeners.get('input') || []) fn({ target: editable });
  assert.equal(paragraphNodes.map(n => n.__text).join(''), '#code-');
  assert.equal(paragraphNodes[0].__mode, 'normal');

  // 7. Non-composer submit button outside composer card does NOT expand chips in lastComposerEditable
  paragraphNodes.splice(0, paragraphNodes.length, makeLexicalText('#代码审查 '));
  caretOffset = paragraphNodes[0].__text.length;
  for (const fn of listeners.get('input') || []) fn({ target: editable });
  for (const fn of listeners.get('click') || []) fn({ target: outsideSubmitBtn });
  assert.equal(paragraphNodes[0].__text, '代码审查', 'Outside submit button must not expand composer chip');

  // 8. Pressing Enter with `#unknown` open (0 matches) alongside existing chip closes hash menu and expands chip
  paragraphNodes[1].__text = ' #unknown';
  caretOffset = paragraphNodes.map(n => n.__text).join('').length;
  for (const fn of listeners.get('input') || []) fn({ target: editable });
  for (const fn of listeners.get('keydown') || []) fn({ key: 'Enter', target: editable, preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(paragraphNodes.map(n => n.__text).join(''), '用 subagent 做代码审查并优化 #unknown');

  // 9. Replacing `#rev` right before `\nnext` keeps caret before `\n` (not jumping to next line)
  paragraphNodes.splice(0, paragraphNodes.length, makeLexicalText('#rev\nnext'));
  caretOffset = 4;
  for (const fn of listeners.get('input') || []) fn({ target: editable });
  for (const fn of listeners.get('keydown') || []) fn({ key: 'Enter', target: editable, preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(paragraphNodes.map(n => n.__text).join(''), 'review\nnext');
  assert.equal(caretOffset, 6, 'Caret must stay before \\n after chip');

  // 10. Disposing clears data-agy-prompt-active / data-agy-prompt-chip and unregisters Lexical update listeners
  assert.equal(docEl.hasAttribute('data-agy-prompt-active'), true);
  assert.equal(keyToSpan.get(paragraphNodes[0].__key).getAttribute('data-agy-prompt-chip'), 'true');
  assert.ok(updateListeners.size > 0);
  context.__agyPowertools.dispose();
  assert.equal(docEl.hasAttribute('data-agy-prompt-active'), false);
  assert.equal(editable.querySelectorAll('[data-agy-prompt-chip]').length, 0);
  assert.equal(updateListeners.size, 0);
});
