import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPOSER_HOLD_SPACE_DEFAULT_MS,
  COMPOSER_HOLD_SPACE_IME_COOLDOWN_MS,
  findComposerVoiceButton,
  findComposerVoiceRoot,
  installComposerHoldSpaceVoice,
  isHoldSpaceVoiceTarget,
  removeInsertedLeadingSpace
} from '../lib/native-composer-voice.mjs';

function createFakeTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    pending,
    setTimeoutFn(fn, delay) {
      const id = nextId++;
      pending.set(id, { id, fn, delay });
      return id;
    },
    clearTimeoutFn(id) {
      pending.delete(id);
    },
    flushNext() {
      const first = pending.values().next().value;
      if (!first) return false;
      pending.delete(first.id);
      first.fn();
      return true;
    },
    get count() {
      return pending.size;
    }
  };
}

function createFakeElement({
  tagName = 'DIV',
  attrs = {},
  textContent = '',
  className = '',
  disabled = false,
  hidden = false,
  rect = { width: 24, height: 24, top: 600, left: 300 },
  isContentEditable
} = {}) {
  const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
  const children = [];
  let clicks = 0;
  let focuses = 0;

  const el = {
    nodeType: 1,
    tagName,
    className,
    disabled,
    hidden,
    isConnected: true,
    dataset: {},
    style: {},
    parentElement: null,
    children,
    _text: textContent,
    _onClick: null,
    get childElementCount() {
      return children.length;
    },
    get textContent() {
      if (!children.length) return this._text;
      return this._text + children.map(c => c.textContent || '').join('');
    },
    set textContent(value) {
      this._text = String(value ?? '');
    },
    get isContentEditable() {
      if (isContentEditable !== undefined) return isContentEditable;
      return attrMap.get('contenteditable') === 'true';
    },
    append(...items) {
      for (const item of items) {
        if (!item) continue;
        item.parentElement = this;
        item.isConnected = true;
        children.push(item);
      }
    },
    remove() {
      this.isConnected = false;
      if (this.parentElement?.children) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      this.parentElement = null;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    setAttribute(name, value) {
      attrMap.set(name, String(value));
    },
    getAttribute(name) {
      return attrMap.has(name) ? attrMap.get(name) : null;
    },
    hasAttribute(name) {
      return attrMap.has(name);
    },
    removeAttribute(name) {
      attrMap.delete(name);
    },
    getBoundingClientRect() {
      return rect;
    },
    matches(selector) {
      return matchesSimpleSelector(this, selector);
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches?.(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selector) {
      const result = [];
      const walk = node => {
        for (const child of node.children || []) {
          if (child.nodeType === 1) {
            if (matchesSimpleSelector(child, selector)) result.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return result;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    dispatchEvent() {
      return true;
    },
    focus() {
      focuses += 1;
    },
    get focuses() {
      return focuses;
    },
    click() {
      clicks += 1;
      this._onClick?.(this);
    },
    get clicks() {
      return clicks;
    }
  };
  return el;
}

function matchesSingleSelector(el, raw) {
  const s = raw.trim();
  if (!s) return false;
  const parts = s.split(/\s+/);
  const tail = parts.at(-1);
  if (!matchAtom(el, tail)) return false;
  if (parts.length === 1) return true;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchAtom(cur, parts[i])) cur = cur.parentElement;
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

function matchAtom(el, atom) {
  let rem = atom;
  const negated = [];
  rem = rem.replace(/:not\(([^)]+)\)/g, (_m, inner) => {
    negated.push(inner);
    return '';
  });

  const tagMatch = rem.match(/^[a-zA-Z0-9_-]+/);
  if (tagMatch) {
    if (String(el.tagName || '').toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rem = rem.slice(tagMatch[0].length);
  }

  for (const cls of rem.match(/\.[a-zA-Z0-9_-]+/g) || []) {
    const classNames = String(el.className || '').split(/\s+/).filter(Boolean);
    if (!classNames.includes(cls.slice(1))) return false;
  }

  const attrRe = /\[([^\]=*~]+)(?:(\*?)=["']([^"']*)["'])?\]/g;
  let m;
  while ((m = attrRe.exec(rem)) !== null) {
    const [, attr, op, expected] = m;
    const actual = el.getAttribute?.(attr);
    if (op === '*') {
      if (!String(actual || '').includes(expected)) return false;
    } else if (expected !== undefined) {
      if (actual !== expected) return false;
    } else if (!el.hasAttribute?.(attr)) {
      return false;
    }
  }

  for (const neg of negated) {
    if (matchAtom(el, neg)) return false;
  }
  return true;
}

function matchesSimpleSelector(el, selector) {
  return String(selector || '')
    .split(',')
    .some(part => matchesSingleSelector(el, part));
}

function createMockDocument({ hidden = false } = {}) {
  const listeners = new Map();
  const winListeners = new Map();
  const body = createFakeElement({ tagName: 'BODY' });
  const document = {
    hidden,
    body,
    activeElement: null,
    defaultView: {
      innerHeight: 900,
      Event: class {
        constructor(type, init = {}) {
          this.type = type;
          this.bubbles = Boolean(init.bubbles);
          this.cancelable = Boolean(init.cancelable);
        }
      },
      InputEvent: class {
        constructor(type, init = {}) {
          this.type = type;
          this.inputType = init.inputType || '';
          this.bubbles = Boolean(init.bubbles);
          this.cancelable = Boolean(init.cancelable);
        }
      },
      addEventListener(type, fn, opts) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push({ fn, opts });
        opts?.signal?.addEventListener?.('abort', () => {
          const list = winListeners.get(type) || [];
          winListeners.set(type, list.filter(item => item.fn !== fn));
        }, { once: true });
      },
      dispatch(type, event = {}) {
        for (const item of [...(winListeners.get(type) || [])]) item.fn(event);
      }
    },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, opts });
      opts?.signal?.addEventListener?.('abort', () => {
        const list = listeners.get(type) || [];
        listeners.set(type, list.filter(item => item.fn !== fn));
      }, { once: true });
    },
    createElement(tag) {
      return createFakeElement({ tagName: String(tag || 'DIV').toUpperCase() });
    },
    querySelector(selector) {
      return body.querySelector(selector);
    },
    querySelectorAll(selector) {
      return body.querySelectorAll(selector);
    },
    emit(type, event = {}) {
      for (const item of [...(listeners.get(type) || [])]) item.fn(event);
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    }
  };
  return document;
}

function makeSpaceEvent({ repeat = false, isComposing = false, keyCode = 32, code = 'Space', key = ' ', ctrlKey = false, metaKey = false, altKey = false, shiftKey = false, target } = {}) {
  const evt = {
    code,
    key,
    keyCode,
    repeat,
    isComposing,
    ctrlKey,
    metaKey,
    altKey,
    shiftKey,
    target,
    defaultPrevented: false,
    stopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    }
  };
  return evt;
}

function createComposerFixture({ initialText = '', recordAttrs = { 'aria-label': 'Record Audio' }, withStop = true, withCancel = false, withStopAndSend = true } = {}) {
  const card = createFakeElement({ tagName: 'DIV', className: 'surface-composer-card', attrs: { 'data-testid': 'agent-input-box' } });
  const editor = createFakeElement({
    tagName: 'DIV',
    textContent: initialText,
    attrs: { contenteditable: 'true', 'data-lexical-editor': 'true', 'aria-label': 'Message input' }
  });
  const recordBtn = createFakeElement({ tagName: 'BUTTON', attrs: recordAttrs });
  let stopBtn = null;
  let cancelBtn = null;
  let stopAndSendBtn = null;
  let lastStopBtn = null;
  let lastCancelBtn = null;
  let lastStopAndSendBtn = null;

  const cleanupRecordingUi = () => {
    stopBtn?.remove();
    cancelBtn?.remove();
    stopAndSendBtn?.remove();
    stopBtn = null;
    cancelBtn = null;
    stopAndSendBtn = null;
  };

  recordBtn._onClick = () => {
    if (withStop && !stopBtn) {
      stopBtn = createFakeElement({ tagName: 'BUTTON', attrs: { 'aria-label': 'Stop Recording' } });
      stopBtn._onClick = cleanupRecordingUi;
      lastStopBtn = stopBtn;
      card.append(stopBtn);
    }
    if (withStopAndSend && !stopAndSendBtn) {
      stopAndSendBtn = createFakeElement({ tagName: 'BUTTON', attrs: { 'aria-label': 'Stop Recording and Send' } });
      stopAndSendBtn._onClick = cleanupRecordingUi;
      lastStopAndSendBtn = stopAndSendBtn;
      card.append(stopAndSendBtn);
    }
    if (withCancel && !cancelBtn) {
      cancelBtn = createFakeElement({ tagName: 'BUTTON', attrs: { 'aria-label': 'Cancel recording' } });
      cancelBtn._onClick = cleanupRecordingUi;
      lastCancelBtn = cancelBtn;
      card.append(cancelBtn);
    }
  };

  card.append(editor, recordBtn);
  return {
    card,
    editor,
    recordBtn,
    getStopBtn: () => lastStopBtn,
    getCancelBtn: () => lastCancelBtn,
    getStopAndSendBtn: () => lastStopAndSendBtn
  };
}

test('short Space press stays zero-latency and leaves typed space intact without triggering recording', () => {
  const doc = createMockDocument();
  const timers = createFakeTimers();
  const fx = createComposerFixture({ initialText: 'hello' });
  doc.body.append(fx.card);
  const controller = new AbortController();

  const handle = installComposerHoldSpaceVoice(doc, {
    enabled: () => true,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    signal: controller.signal
  });

  const down = makeSpaceEvent({ target: fx.editor });
  doc.emit('keydown', down);
  assert.equal(down.defaultPrevented, false);
  assert.equal(handle.isHolding(), true);
  assert.equal(timers.count, 1);

  fx.editor.textContent = 'hello ';
  doc.emit('input', { target: fx.editor, inputType: 'insertText', data: ' ' });

  const up = makeSpaceEvent({ target: fx.editor });
  doc.emit('keyup', up);
  assert.equal(up.defaultPrevented, false);
  assert.equal(handle.isHolding(), false);
  assert.equal(handle.isRecording(), false);
  assert.equal(timers.count, 0);
  assert.equal(fx.editor.textContent, 'hello ');
  assert.equal(fx.recordBtn.clicks, 0);
});

test('holding Space triggers Record Audio, removes leading space, blocks repeats, and stops without sending on release', () => {
  const doc = createMockDocument();
  const timers = createFakeTimers();
  const fx = createComposerFixture({ initialText: 'draft' });
  doc.body.append(fx.card);
  let execDeleteCalls = 0;
  doc.execCommand = cmd => {
    if (cmd === 'delete' && fx.editor.textContent.endsWith(' ')) {
      execDeleteCalls += 1;
      fx.editor.textContent = fx.editor.textContent.slice(0, -1);
      return true;
    }
    return false;
  };
  const controller = new AbortController();

  const handle = installComposerHoldSpaceVoice(doc, {
    enabled: () => true,
    text: zh => zh,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    signal: controller.signal
  });

  doc.emit('keydown', makeSpaceEvent({ target: fx.editor }));
  fx.editor.textContent = 'draft ';
  doc.emit('input', { target: fx.editor, inputType: 'insertText', data: ' ' });

  // 长按期间操作系统自动 repeat 的空格事件应被拦截
  const repeatEvt = makeSpaceEvent({ target: fx.editor, repeat: true });
  doc.emit('keydown', repeatEvt);
  assert.equal(repeatEvt.defaultPrevented, true);
  assert.equal(repeatEvt.stopped, true);

  assert.equal(timers.pending.values().next().value.delay, COMPOSER_HOLD_SPACE_DEFAULT_MS);
  assert.equal(timers.flushNext(), true);

  assert.equal(handle.isRecording(), true);
  assert.equal(handle.isHolding(), false);
  assert.equal(execDeleteCalls, 1);
  assert.equal(fx.editor.textContent, 'draft');
  assert.equal(fx.recordBtn.clicks, 1);

  const hint = doc.querySelector('[data-agy-powertools-root="composer-voice-hint"]');
  assert.ok(hint);
  assert.match(hint.textContent, /正在录制语音/);
  assert.doesNotMatch(hint.textContent, /[\u00b7\u2022\u2027\u30fb]/);

  // 松开空格：点击 Stop Recording，且绝不误点 Stop Recording and Send
  const up = makeSpaceEvent({ target: fx.editor });
  doc.emit('keyup', up);
  assert.equal(up.defaultPrevented, true);
  assert.equal(handle.isRecording(), false);
  assert.equal(fx.getStopBtn().clicks, 1);
  assert.equal(fx.getStopAndSendBtn().clicks, 0);
  assert.equal(doc.querySelector('[data-agy-powertools-root="composer-voice-hint"]'), null);
  assert.equal(fx.editor.focuses, 1);
});

test('Esc cancels active recording and suppresses trailing Space repeat/keyup until released', () => {
  const doc = createMockDocument();
  const timers = createFakeTimers();
  const fx = createComposerFixture({ withStop: true, withCancel: true });
  doc.body.append(fx.card);

  const handle = installComposerHoldSpaceVoice(doc, {
    enabled: () => true,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn
  });

  doc.emit('keydown', makeSpaceEvent({ target: fx.editor }));
  fx.editor.textContent = ' ';
  timers.flushNext();
  assert.equal(handle.isRecording(), true);

  const esc = { code: 'Escape', key: 'Escape', target: fx.editor, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
  doc.emit('keydown', esc);
  assert.equal(esc.defaultPrevented, true);
  assert.equal(handle.isRecording(), false);
  assert.equal(fx.getCancelBtn().clicks, 1);
  assert.equal(fx.getStopBtn().clicks, 0);
  assert.equal(doc.querySelector('[data-agy-powertools-root="composer-voice-hint"]'), null);

  // Esc 取消后、用户手指尚未离开空格前，不应产生新空格输入
  const lingeringRepeat = makeSpaceEvent({ target: fx.editor, repeat: true });
  doc.emit('keydown', lingeringRepeat);
  assert.equal(lingeringRepeat.defaultPrevented, true);

  const trailingUp = makeSpaceEvent({ target: fx.editor });
  doc.emit('keyup', trailingUp);
  assert.equal(trailingUp.defaultPrevented, true);

  // 松开之后再次短按恢复正常
  const freshDown = makeSpaceEvent({ target: fx.editor });
  doc.emit('keydown', freshDown);
  assert.equal(freshDown.defaultPrevented, false);
  assert.equal(handle.isHolding(), true);
});

test('supports toggle buttons and prevents double-click when recording failed to enter recording state', () => {
  const doc = createMockDocument();
  const timers = createFakeTimers();

  // Case 1: Toggle 型按钮（点击后自身变为 aria-pressed="true"）
  const fxToggle = createComposerFixture({ withStop: false, withStopAndSend: false });
  fxToggle.recordBtn._onClick = () => fxToggle.recordBtn.setAttribute('aria-pressed', 'true');
  doc.body.append(fxToggle.card);

  const h1 = installComposerHoldSpaceVoice(doc, {
    enabled: () => true,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn
  });
  doc.emit('keydown', makeSpaceEvent({ target: fxToggle.editor }));
  timers.flushNext();
  assert.equal(h1.isRecording(), true);
  doc.emit('keyup', makeSpaceEvent({ target: fxToggle.editor }));
  assert.equal(fxToggle.recordBtn.clicks, 2);

  h1.dispose();
  fxToggle.card.remove();

  // Case 2: 按钮点击后完全无状态变化，松开时绝不二次点击以免反向开启录音
  const fxNoop = createComposerFixture({ withStop: false, withStopAndSend: false });
  fxNoop.recordBtn._onClick = null;
  doc.body.append(fxNoop.card);

  const h2 = installComposerHoldSpaceVoice(doc, {
    enabled: () => true,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn
  });
  doc.emit('keydown', makeSpaceEvent({ target: fxNoop.editor }));
  timers.flushNext();
  doc.emit('keyup', makeSpaceEvent({ target: fxNoop.editor }));
  assert.equal(fxNoop.recordBtn.clicks, 1);
  h2.dispose();
});

test('never triggers Voice mode live call buttons and respects localized/unavailable dictation buttons', () => {
  const card = createFakeElement({ tagName: 'DIV', className: 'surface-composer-card' });
  const livePill = createFakeElement({ tagName: 'DIV', attrs: { 'data-testid': 'voice-live-pill' } });
  const liveStart = createFakeElement({ tagName: 'BUTTON', attrs: { 'data-testid': 'voice-start-button', 'aria-label': 'Start Voice mode' } });
  const micSvg = createFakeElement({ tagName: 'SVG', className: 'lucide-mic' });
  liveStart.append(micSvg);
  livePill.append(liveStart);

  const unavailableBtn = createFakeElement({ tagName: 'BUTTON', attrs: { title: '语音听写不可用', 'data-agy-original-title': 'Voice dictation unavailable' } });
  card.append(livePill, unavailableBtn);
  assert.equal(findComposerVoiceButton(card, 'record'), null);

  // 中文 title / original-title（经 i18n 改写与 tooltip 迁移后）
  const zhBtn = createFakeElement({ tagName: 'BUTTON', attrs: { 'data-agy-native-title': 'Record Audio', 'data-pt-tip': '录制语音' } });
  card.append(zhBtn);
  assert.equal(findComposerVoiceButton(card, 'record'), zhBtn);

  zhBtn.remove();
  // 唯一 mic 图标按钮兜底
  const iconOnlyBtn = createFakeElement({ tagName: 'BUTTON', attrs: { 'aria-label': 'Audio input' } });
  iconOnlyBtn.append(createFakeElement({ tagName: 'SVG', className: 'lucide lucide-mic' }));
  card.append(iconOnlyBtn);
  assert.equal(findComposerVoiceButton(card, 'record'), iconOnlyBtn);

  // 多个 mic 图标按钮存在歧义时不盲猜
  const secondMicBtn = createFakeElement({ tagName: 'BUTTON', attrs: { 'aria-label': 'Another mic' } });
  secondMicBtn.append(createFakeElement({ tagName: 'SVG', attrs: { 'data-lucide': 'mic' } }));
  card.append(secondMicBtn);
  assert.equal(findComposerVoiceButton(card, 'record'), null);
});

test('ignores IME composition, cooldown window, modifier keys, non-space typing, and non-composer editors', () => {
  let nowMs = 1000;
  const doc = createMockDocument();
  const timers = createFakeTimers();
  const fx = createComposerFixture({ initialText: '中文' });
  doc.body.append(fx.card);

  const handle = installComposerHoldSpaceVoice(doc, {
    enabled: () => true,
    now: () => nowMs,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn
  });

  // IME event.isComposing / keyCode 229
  doc.emit('keydown', makeSpaceEvent({ target: fx.editor, isComposing: true }));
  doc.emit('keydown', makeSpaceEvent({ target: fx.editor, keyCode: 229 }));
  assert.equal(handle.isHolding(), false);

  // compositionstart -> compositionend + cooldown
  doc.emit('compositionstart');
  doc.emit('keydown', makeSpaceEvent({ target: fx.editor }));
  assert.equal(handle.isHolding(), false);
  nowMs += 50;
  doc.emit('compositionend');
  doc.emit('keydown', makeSpaceEvent({ target: fx.editor }));
  assert.equal(handle.isHolding(), false);

  nowMs += COMPOSER_HOLD_SPACE_IME_COOLDOWN_MS + 1;
  // Modifier keys
  for (const mod of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey']) {
    doc.emit('keydown', makeSpaceEvent({ target: fx.editor, [mod]: true }));
    assert.equal(handle.isHolding(), false);
  }

  // Non-space key during hold cancels pending trigger
  doc.emit('keydown', makeSpaceEvent({ target: fx.editor }));
  assert.equal(handle.isHolding(), true);
  doc.emit('keydown', { code: 'KeyA', key: 'a', keyCode: 65, target: fx.editor });
  assert.equal(handle.isHolding(), false);
  assert.equal(timers.count, 0);

  // Non-composer scopes must return false
  const terminal = createFakeElement({ tagName: 'DIV', className: 'xterm' });
  const termEditable = createFakeElement({ tagName: 'DIV', attrs: { contenteditable: 'true' } });
  terminal.append(termEditable);
  assert.equal(isHoldSpaceVoiceTarget(termEditable), false);

  const monaco = createFakeElement({ tagName: 'DIV', className: 'monaco-editor' });
  const monacoEditable = createFakeElement({ tagName: 'DIV', attrs: { contenteditable: 'true' } });
  monaco.append(monacoEditable);
  assert.equal(isHoldSpaceVoiceTarget(monacoEditable), false);

  const inlineEdit = createFakeElement({ tagName: 'DIV', attrs: { 'data-testid': 'agy-inline-edit-host' } });
  const inlineEditable = createFakeElement({ tagName: 'DIV', attrs: { contenteditable: 'true' } });
  inlineEdit.append(inlineEditable);
  assert.equal(isHoldSpaceVoiceTarget(inlineEditable), false);

  const inputEl = createFakeElement({ tagName: 'INPUT' });
  assert.equal(isHoldSpaceVoiceTarget(inputEl), false);

  // Text node inside valid composer editor works unless popup listbox is open
  const textNode = { nodeType: 3, parentElement: fx.editor };
  assert.equal(isHoldSpaceVoiceTarget(textNode), true);
  const listbox = createFakeElement({ tagName: 'DIV', attrs: { role: 'listbox' } });
  fx.card.append(listbox);
  assert.equal(isHoldSpaceVoiceTarget(fx.editor), false);
});

test('interruptions (blur, visibilitychange, AbortSignal) stop active recording cleanly and remove leading space fallback works', () => {
  const doc = createMockDocument();
  const timers = createFakeTimers();
  const fx = createComposerFixture({ initialText: 'hello' });
  doc.body.append(fx.card);
  const controller = new AbortController();

  // 没有 execCommand 时，纯文本回退也能安全撤回新增的一个前导空格
  fx.editor.textContent = 'hello ';
  assert.equal(removeInsertedLeadingSpace(doc, fx.editor, 'hello'), true);
  assert.equal(fx.editor.textContent, 'hello');
  // 前后不一致时绝不误删已有字符
  fx.editor.textContent = 'hello world';
  assert.equal(removeInsertedLeadingSpace(doc, fx.editor, 'hello'), false);
  fx.editor.textContent = 'hello';

  const handle = installComposerHoldSpaceVoice(doc, {
    enabled: () => true,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    signal: controller.signal
  });

  // blur stops active recording
  doc.emit('keydown', makeSpaceEvent({ target: fx.editor }));
  timers.flushNext();
  assert.equal(handle.isRecording(), true);
  doc.defaultView.dispatch('blur');
  assert.equal(handle.isRecording(), false);
  assert.equal(fx.getStopBtn().clicks, 1);
  assert.equal(doc.querySelector('[data-agy-powertools-root="composer-voice-hint"]'), null);

  // visibilitychange (hidden = true) cancels pending hold
  doc.emit('keydown', makeSpaceEvent({ target: fx.editor }));
  assert.equal(handle.isHolding(), true);
  doc.hidden = true;
  doc.emit('visibilitychange');
  assert.equal(handle.isHolding(), false);
  assert.equal(timers.count, 0);

  // AbortSignal removes all document listeners
  assert.ok(doc.listenerCount('keydown') >= 1);
  controller.abort();
  assert.equal(doc.listenerCount('keydown'), 0);
  assert.equal(doc.listenerCount('keyup'), 0);
});
