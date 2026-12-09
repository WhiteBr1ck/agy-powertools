// 对话输入框聚焦时，长按空格唤起原生语音录制（松开停止，按 Esc 取消）。

export const COMPOSER_HOLD_SPACE_DEFAULT_MS = 400;
export const COMPOSER_HOLD_SPACE_IME_COOLDOWN_MS = 120;

const COMPOSER_VOICE_CARD_SELECTOR = '.surface-composer-card, [data-testid="agent-input-box"]';
const COMPOSER_VOICE_INPUT_SELECTOR = '[data-lexical-editor="true"], [contenteditable="true"]';
const COMPOSER_VOICE_SCOPE_SELECTOR = '.surface-composer-card, [data-testid="agent-input-box"], [aria-label="Message input"], [data-agy-original-aria-label="Message input"]';
const COMPOSER_VOICE_EXCLUDED_SELECTOR = '.xterm, .monaco-editor, .monaco-diff-editor, [data-testid="agy-powertools-page"], [data-agy-powertools-root], [data-agy-ext-root], [data-agy-management-page], [data-testid="agy-inline-edit-host"], [data-testid="comment-box"], [role="dialog"], [aria-modal="true"]';
const COMPOSER_VOICE_LIVE_MODE_SELECTOR = '[data-testid="voice-live-pill"], [data-testid="voice-start-button"], [data-testid="voice-end-button"]';

const COMPOSER_VOICE_RECORD_LABELS = new Set([
  'record audio',
  'start recording',
  'voice dictation',
  'dictate',
  '录制语音',
  '錄製語音',
  '音声を録音',
  '음성 녹음',
  "enregistrer l'audio",
  'audio aufnehmen',
  'grabar audio',
  'записать аудио',
  'ghi âm',
  'gravar áudio',
  'ses kaydet',
  'บันทึกเสียง'
]);

const COMPOSER_VOICE_STOP_LABELS = new Set([
  'stop recording',
  '停止录制',
  '停止錄製',
  '録音を停止',
  '녹음 중지',
  "arrêter l'enregistrement",
  'aufnahme stoppen',
  'detener grabación',
  'остановить запись',
  'dừng ghi âm',
  'parar gravação',
  'kaydı durdur',
  'หยุดการบันทึก'
]);

const COMPOSER_VOICE_CANCEL_LABELS = new Set([
  'cancel recording',
  '取消录制',
  '取消錄製',
  '録音をキャンセル',
  '녹음 취소',
  "annuler l'enregistrement",
  'aufnahme abbrechen',
  'cancelar grabación',
  'отменить запись',
  'hủy ghi âm',
  'cancelar gravação',
  'kaydı iptal et',
  'ยกเลิกการบันทึก'
]);

const COMPOSER_VOICE_UNAVAILABLE_LABELS = new Set([
  'voice dictation unavailable',
  '语音听写不可用',
  '語音聽寫不可用',
  '音声入力は利用できません',
  '음성 받아쓰기를 사용할 수 없음',
  'dictée vocale indisponible',
  'sprachdiktat nicht verfügbar',
  'dictado por voz no disponible',
  'голосовая диктовка недоступна',
  'đọc chính tả bằng giọng nói không khả dụng',
  'ditado por voz indisponível',
  'sesli dikte kullanılamıyor',
  'ไม่สามารถใช้การป้อนข้อมูลด้วยเสียงได้'
]);

const COMPOSER_VOICE_RECORDING_STATE_LABELS = new Set([
  'recording',
  '正在录制',
  '正在錄製',
  'stop transcription',
  '停止转写',
  '停止轉寫'
]);

function composerVoiceNormalizeLabel(value) {
  return String(value || '')
    .replaceAll('’', "'")
    .replaceAll('＇', "'")
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function composerVoiceAsElement(target) {
  if (!target || typeof target !== 'object') return null;
  if (target.nodeType === 3) return target.parentElement || null;
  return target;
}

function composerVoiceIsSpaceKey(event) {
  if (!event) return false;
  return event.code === 'Space' || event.key === ' ' || event.key === 'Spacebar';
}

function composerVoiceIsEscapeKey(event) {
  if (!event) return false;
  return event.code === 'Escape' || event.key === 'Escape' || event.key === 'Esc';
}

function composerVoiceIsVisibleElement(el) {
  if (!el || el.hidden === true || el.isConnected === false) return false;
  if (el.getAttribute?.('aria-hidden') === 'true') return false;
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    if (rect && rect.width === 0 && rect.height === 0) return false;
  }
  return true;
}

function composerVoiceCollectLabels(btn) {
  const raw = [
    btn.getAttribute?.('data-agy-original-aria-label'),
    btn.getAttribute?.('aria-label'),
    btn.getAttribute?.('data-agy-original-title'),
    btn.getAttribute?.('data-agy-native-title'),
    btn.getAttribute?.('title'),
    btn.getAttribute?.('data-pt-tip')
  ];
  const text = String(btn.textContent || '').trim();
  if (text && text.length <= 40) raw.push(text);
  const out = [];
  for (const item of raw) {
    const norm = composerVoiceNormalizeLabel(item);
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

function composerVoiceIsStopAndSend(labels) {
  return labels.some(text =>
    text.includes('and send') ||
    text.includes('并发送') ||
    text.includes('並傳送') ||
    text.includes('후 전송') ||
    text.includes('して送信')
  );
}

function composerVoiceMatchesKind(labels, testId, kind) {
  if (kind === 'record') {
    if (labels.some(label => COMPOSER_VOICE_RECORD_LABELS.has(label))) return true;
    return /^(?:voice-dictation|record-audio|audio-record|dictation)-(?:button|btn|trigger|start)$/.test(testId);
  }
  if (kind === 'stop') {
    if (composerVoiceIsStopAndSend(labels)) return false;
    if (labels.some(label => COMPOSER_VOICE_STOP_LABELS.has(label))) return true;
    return /^(?:voice-dictation|record-audio|audio-record|dictation)-stop(?:-button|-btn)?$/.test(testId);
  }
  if (kind === 'cancel') {
    if (labels.some(label => COMPOSER_VOICE_CANCEL_LABELS.has(label))) return true;
    return /^(?:voice-dictation|record-audio|audio-record|dictation)-cancel(?:-button|-btn)?$/.test(testId);
  }
  return false;
}

export function findComposerVoiceRoot(target) {
  const el = composerVoiceAsElement(target);
  if (!el || typeof el.closest !== 'function') return null;
  return el.closest('.surface-composer-card') || el.closest('[data-testid="agent-input-box"]') || el.closest('form') || null;
}

export function isHoldSpaceVoiceTarget(target) {
  const el = composerVoiceAsElement(target);
  if (!el || typeof el.closest !== 'function') return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return false;
  if (el.closest(COMPOSER_VOICE_EXCLUDED_SELECTOR)) return false;

  const editor = el.closest(COMPOSER_VOICE_INPUT_SELECTOR);
  if (!editor || typeof editor.closest !== 'function') return false;
  if (editor.closest(COMPOSER_VOICE_EXCLUDED_SELECTOR)) return false;
  if (editor.getAttribute?.('contenteditable') === 'false' || editor.isContentEditable === false) return false;
  if (editor.getAttribute?.('aria-readonly') === 'true' || editor.getAttribute?.('aria-disabled') === 'true') return false;
  if (!editor.closest(COMPOSER_VOICE_SCOPE_SELECTOR)) return false;

  // 斜杠命令、@提及或自动补全列表展开时，放行空格键避免干扰选择。
  if (editor.getAttribute?.('aria-expanded') === 'true') return false;
  if (String(editor.getAttribute?.('aria-activedescendant') || '').trim()) return false;
  const composer = findComposerVoiceRoot(editor);
  if (composer && typeof composer.querySelectorAll === 'function') {
    const popups = composer.querySelectorAll('[role="listbox"]:not([hidden]), [role="menu"]:not([hidden])');
    for (const popup of popups) {
      if (composerVoiceIsVisibleElement(popup)) return false;
    }
  }
  return true;
}

export function findComposerVoiceButton(root, kind = 'record') {
  if (!root || typeof root.querySelectorAll !== 'function') return null;
  const buttons = root.querySelectorAll('button, [role="button"]');
  const candidates = [];

  for (const btn of buttons) {
    if (!btn) continue;
    if (btn.closest?.('[data-agy-powertools-root], [data-agy-ext-root]')) continue;
    if (btn.matches?.(COMPOSER_VOICE_LIVE_MODE_SELECTOR) || btn.closest?.(COMPOSER_VOICE_LIVE_MODE_SELECTOR)) continue;
    if (btn.disabled === true || btn.hasAttribute?.('disabled') || btn.getAttribute?.('aria-disabled') === 'true') continue;
    if (!composerVoiceIsVisibleElement(btn)) continue;

    const labels = composerVoiceCollectLabels(btn);
    const testId = composerVoiceNormalizeLabel(btn.getAttribute?.('data-testid') || '');
    if (labels.some(label => COMPOSER_VOICE_UNAVAILABLE_LABELS.has(label) || label.includes('voice mode'))) continue;
    if (/^voice-(?:start|end|live)/.test(testId)) continue;

    candidates.push({ btn, labels, testId });
  }

  for (const item of candidates) {
    if (composerVoiceMatchesKind(item.labels, item.testId, kind)) return item.btn;
  }

  // 二级兜底仅用于开始录音：当且仅当不存在 stop/cancel 按钮，且仅有唯一 mic 图标按钮时命中。
  if (kind !== 'record') return null;
  if (candidates.some(item => composerVoiceMatchesKind(item.labels, item.testId, 'stop') || composerVoiceMatchesKind(item.labels, item.testId, 'cancel'))) {
    return null;
  }

  const micMatches = candidates.filter(({ btn, labels }) => {
    if (!btn.querySelector?.('svg.lucide-mic, svg[data-lucide="mic"], svg[class*="lucide-mic"]')) return false;
    return !labels.some(label =>
      label.includes('stop') ||
      label.includes('cancel') ||
      label.includes('send') ||
      label.includes('停止') ||
      label.includes('取消') ||
      label.includes('发送') ||
      label.includes('傳送') ||
      COMPOSER_VOICE_RECORDING_STATE_LABELS.has(label)
    );
  });
  return micMatches.length === 1 ? micMatches[0].btn : null;
}

export function removeInsertedLeadingSpace(document, editor, beforeText) {
  if (!editor) return false;
  const prev = String(beforeText ?? '');
  const current = String(editor.textContent ?? '');
  if (current.length !== prev.length + 1) return false;

  // 定位并验证恰好只新增了一个空格字符，避免误删用户已有草稿。
  let diffIndex = 0;
  while (diffIndex < prev.length && prev[diffIndex] === current[diffIndex]) {
    diffIndex += 1;
  }
  const insertedChar = current[diffIndex];
  if (insertedChar !== ' ' && insertedChar !== '\u00a0') return false;
  if (prev.slice(diffIndex) !== current.slice(diffIndex + 1)) return false;

  const view = document?.defaultView;
  const selection = view?.getSelection?.() || document?.getSelection?.() || null;
  if (selection && selection.rangeCount > 0) {
    if (selection.isCollapsed === false) return false;
    if (selection.anchorNode?.nodeType === 3 && selection.anchorOffset > 0) {
      const charBeforeCaret = selection.anchorNode.nodeValue?.[selection.anchorOffset - 1];
      if (charBeforeCaret !== ' ' && charBeforeCaret !== '\u00a0') return false;
    }
  }

  if (typeof document?.execCommand === 'function') {
    try {
      document.execCommand('delete', false);
      if (String(editor.textContent ?? '').length < current.length) return true;
    } catch {}
  }

  const InputEventCtor = view?.InputEvent || globalThis.InputEvent || view?.Event || globalThis.Event;
  if (typeof editor.dispatchEvent === 'function' && InputEventCtor) {
    try {
      const beforeEvt = InputEventCtor === (view?.InputEvent || globalThis.InputEvent)
        ? new InputEventCtor('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true })
        : Object.assign(new InputEventCtor('beforeinput', { bubbles: true, cancelable: true }), { inputType: 'deleteContentBackward' });
      editor.dispatchEvent(beforeEvt);
      if (String(editor.textContent ?? '').length < current.length) return true;
    } catch {}
  }

  const dispatchInput = () => {
    const EventCtor = view?.Event || globalThis.Event;
    if (typeof editor.dispatchEvent === 'function' && EventCtor) {
      try { editor.dispatchEvent(new EventCtor('input', { bubbles: true })); } catch {}
    }
  };

  if (selection?.anchorNode?.nodeType === 3 && selection.anchorOffset > 0) {
    const node = selection.anchorNode;
    const offset = selection.anchorOffset;
    const textVal = String(node.nodeValue || '');
    if (textVal[offset - 1] === ' ' || textVal[offset - 1] === '\u00a0') {
      node.nodeValue = textVal.slice(0, offset - 1) + textVal.slice(offset);
      try { selection.collapse?.(node, offset - 1); } catch {}
      dispatchInput();
      return true;
    }
  }

  if (!editor.childElementCount && (current === `${prev} ` || current === `${prev}\u00a0`)) {
    editor.textContent = prev;
    dispatchInput();
    return true;
  }
  return false;
}

function composerVoiceSnapshotButton(btn) {
  if (!btn) return null;
  return {
    ariaPressed: btn.getAttribute?.('aria-pressed') ?? null,
    ariaLabel: btn.getAttribute?.('aria-label') ?? null,
    title: btn.getAttribute?.('title') ?? null,
    dataState: btn.getAttribute?.('data-state') ?? null,
    className: String(btn.className || ''),
    textContent: String(btn.textContent || '')
  };
}

function composerVoiceEnteredRecordingState(btn, snap, root) {
  if (findComposerVoiceButton(root, 'cancel')) return true;
  if (!btn) return false;
  if (btn.getAttribute?.('aria-pressed') === 'true') return true;
  if (/record/i.test(String(btn.getAttribute?.('data-state') || ''))) return true;
  const labels = composerVoiceCollectLabels(btn);
  if (labels.some(label => COMPOSER_VOICE_STOP_LABELS.has(label) || COMPOSER_VOICE_RECORDING_STATE_LABELS.has(label))) {
    return true;
  }
  if (!snap) return false;
  return (
    (btn.getAttribute?.('aria-label') ?? null) !== snap.ariaLabel ||
    (btn.getAttribute?.('title') ?? null) !== snap.title ||
    String(btn.textContent || '') !== snap.textContent ||
    String(btn.className || '') !== snap.className
  );
}

export function installComposerHoldSpaceVoice(document, {
  enabled,
  holdMs = COMPOSER_HOLD_SPACE_DEFAULT_MS,
  text,
  signal,
  now = () => Date.now(),
  setTimeoutFn,
  clearTimeoutFn
} = {}) {
  if (!document?.addEventListener) {
    return { dispose() {}, isHolding: () => false, isRecording: () => false };
  }

  const view = document.defaultView || (typeof window !== 'undefined' ? window : null);
  const setTimer = setTimeoutFn || globalThis.setTimeout;
  const clearTimer = clearTimeoutFn || globalThis.clearTimeout;
  const label = (zh, en) => (typeof text === 'function' ? text(zh, en) : en);

  let holding = false;
  let recording = false;
  let suppressSpaceUntilKeyup = false;
  let holdTimer = null;
  let isComposing = false;
  let lastCompositionEndAt = 0;
  let activeEditor = null;
  let activeComposer = null;
  let activeRecordButton = null;
  let activeButtonSnapshot = null;
  let beforeText = '';
  let spaceInserted = false;
  let hintEl = null;

  const hideHint = () => {
    if (!hintEl) return;
    try { hintEl.remove?.(); } catch {}
    hintEl = null;
  };

  const showHint = composer => {
    if (!document.body?.append) return;
    if (!hintEl) {
      hintEl = document.createElement('div');
      hintEl.dataset.agyPowertoolsRoot = 'composer-voice-hint';
      hintEl.setAttribute?.('data-agy-powertools-root', 'composer-voice-hint');
      hintEl.setAttribute?.('data-testid', 'agy-composer-voice-hint');
      hintEl.className = 'agy-composer-voice-hint';
      hintEl.setAttribute?.('role', 'status');
      hintEl.setAttribute?.('aria-live', 'polite');

      const dot = document.createElement('span');
      dot.className = 'agy-composer-voice-dot';
      dot.setAttribute?.('aria-hidden', 'true');

      const msg = document.createElement('span');
      msg.textContent = label(
        '正在录制语音，松开空格停止，按 Esc 取消',
        'Recording voice, release Space to stop, press Esc to cancel'
      );
      hintEl.append(dot, msg);
      document.body.append(hintEl);
    }

    if (hintEl.style && typeof composer?.getBoundingClientRect === 'function' && view?.innerHeight > 0) {
      const rect = composer.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.top > 48) {
        hintEl.style.left = `${Math.round(rect.left + rect.width / 2)}px`;
        hintEl.style.bottom = `${Math.max(16, Math.round(view.innerHeight - rect.top + 8))}px`;
      }
    }
  };

  const clearPendingHold = () => {
    if (holdTimer !== null) {
      clearTimer(holdTimer);
      holdTimer = null;
    }
    holding = false;
    activeEditor = null;
    activeComposer = null;
    beforeText = '';
    spaceInserted = false;
  };

  const resolveScopeRoot = candidate => {
    if (candidate && candidate.isConnected !== false) return candidate;
    return document.querySelector?.('.surface-composer-card') ||
      document.querySelector?.('[data-testid="agent-input-box"]') ||
      document;
  };

  const finishRecording = (mode = 'stop') => {
    const composer = resolveScopeRoot(activeComposer);
    const btn = activeRecordButton;
    const snap = activeButtonSnapshot;
    const editor = activeEditor;

    recording = false;
    activeRecordButton = null;
    activeButtonSnapshot = null;
    activeComposer = null;
    activeEditor = null;
    beforeText = '';
    spaceInserted = false;
    hideHint();

    const targetBtn = mode === 'cancel'
      ? (findComposerVoiceButton(composer, 'cancel') || findComposerVoiceButton(composer, 'stop'))
      : findComposerVoiceButton(composer, 'stop');

    if (targetBtn) {
      targetBtn.click?.();
    } else if (
      btn &&
      btn.isConnected !== false &&
      btn.disabled !== true &&
      btn.getAttribute?.('aria-disabled') !== 'true' &&
      composerVoiceEnteredRecordingState(btn, snap, composer)
    ) {
      btn.click?.();
    }

    if (editor && editor.isConnected !== false && typeof editor.focus === 'function') {
      try { editor.focus(); } catch {}
    }
  };

  const onCompositionStart = () => {
    isComposing = true;
    if (holding && !recording) clearPendingHold();
  };

  const onCompositionEnd = () => {
    isComposing = false;
    lastCompositionEndAt = now();
  };

  const onInput = event => {
    if (!holding || recording || !activeEditor) return;
    const target = composerVoiceAsElement(event?.target);
    if (!target || (target !== activeEditor && !activeEditor.contains?.(target))) return;
    if (
      (event.inputType === 'insertText' && (event.data === ' ' || event.data === '\u00a0')) ||
      String(activeEditor.textContent ?? '').length === beforeText.length + 1
    ) {
      spaceInserted = true;
    }
  };

  const onKeyDown = event => {
    if (!event) return;
    if (recording) {
      if (composerVoiceIsEscapeKey(event)) {
        event.preventDefault?.();
        event.stopPropagation?.();
        suppressSpaceUntilKeyup = true;
        finishRecording('cancel');
        return;
      }
      if (composerVoiceIsSpaceKey(event)) {
        event.preventDefault?.();
        event.stopPropagation?.();
      }
      return;
    }

    if (suppressSpaceUntilKeyup) {
      if (composerVoiceIsSpaceKey(event)) {
        event.preventDefault?.();
        event.stopPropagation?.();
        return;
      }
      suppressSpaceUntilKeyup = false;
    }

    if (holding) {
      if (composerVoiceIsSpaceKey(event)) {
        event.preventDefault?.();
        event.stopPropagation?.();
        return;
      }
      clearPendingHold();
      return;
    }

    if (typeof enabled === 'function' && !enabled()) return;
    if (event.defaultPrevented) return;
    if (!composerVoiceIsSpaceKey(event) || event.repeat) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.isComposing || event.keyCode === 229 || isComposing) return;
    if (now() - lastCompositionEndAt < COMPOSER_HOLD_SPACE_IME_COOLDOWN_MS) return;

    const target = event.target || document.activeElement;
    if (!isHoldSpaceVoiceTarget(target)) return;
    const editor = composerVoiceAsElement(target)?.closest?.(COMPOSER_VOICE_INPUT_SELECTOR);
    const composer = findComposerVoiceRoot(editor);
    if (!editor || !composer) return;
    if (findComposerVoiceButton(composer, 'stop') || findComposerVoiceButton(composer, 'cancel')) return;
    if (!findComposerVoiceButton(composer, 'record')) return;

    // 首次按下空格不阻塞，保证正常打字零延迟。
    holding = true;
    activeEditor = editor;
    activeComposer = composer;
    beforeText = String(editor.textContent ?? '');
    spaceInserted = false;

    const scheduledEditor = editor;
    const scheduledComposer = composer;
    const scheduledBeforeText = beforeText;
    const delayMs = Number.isFinite(Number(holdMs)) && Number(holdMs) > 0 ? Number(holdMs) : COMPOSER_HOLD_SPACE_DEFAULT_MS;

    holdTimer = setTimer(() => {
      holdTimer = null;
      if (!holding || signal?.aborted) return;
      if (typeof enabled === 'function' && !enabled()) {
        clearPendingHold();
        return;
      }
      if (isComposing || scheduledEditor.isConnected === false || scheduledComposer.isConnected === false) {
        clearPendingHold();
        return;
      }
      if (!isHoldSpaceVoiceTarget(scheduledEditor)) {
        clearPendingHold();
        return;
      }
      if (findComposerVoiceButton(scheduledComposer, 'stop') || findComposerVoiceButton(scheduledComposer, 'cancel')) {
        clearPendingHold();
        return;
      }
      const recordBtn = findComposerVoiceButton(scheduledComposer, 'record');
      if (!recordBtn) {
        clearPendingHold();
        return;
      }

      if (spaceInserted || String(scheduledEditor.textContent ?? '').length === scheduledBeforeText.length + 1) {
        removeInsertedLeadingSpace(document, scheduledEditor, scheduledBeforeText);
      }

      activeButtonSnapshot = composerVoiceSnapshotButton(recordBtn);
      activeRecordButton = recordBtn;
      activeComposer = scheduledComposer;
      activeEditor = scheduledEditor;
      holding = false;
      beforeText = '';
      spaceInserted = false;
      recording = true;

      recordBtn.click?.();
      showHint(scheduledComposer);
    }, delayMs);
  };

  const onKeyUp = event => {
    if (!composerVoiceIsSpaceKey(event)) return;
    if (suppressSpaceUntilKeyup) {
      suppressSpaceUntilKeyup = false;
      event.preventDefault?.();
      event.stopPropagation?.();
      return;
    }
    if (recording) {
      event.preventDefault?.();
      event.stopPropagation?.();
      finishRecording('stop');
      return;
    }
    if (holding) clearPendingHold();
  };

  const onPointerDown = () => {
    if (holding && !recording) clearPendingHold();
  };

  const onInterrupt = () => {
    suppressSpaceUntilKeyup = false;
    if (holding) clearPendingHold();
    if (recording) finishRecording('stop');
  };

  const onVisibilityChange = () => {
    if (document.hidden) onInterrupt();
  };

  const dispose = () => {
    onInterrupt();
    hideHint();
  };

  document.addEventListener('compositionstart', onCompositionStart, { capture: true, signal });
  document.addEventListener('compositionend', onCompositionEnd, { capture: true, signal });
  document.addEventListener('input', onInput, { capture: true, signal });
  document.addEventListener('keydown', onKeyDown, { capture: true, signal });
  document.addEventListener('keyup', onKeyUp, { capture: true, signal });
  document.addEventListener('pointerdown', onPointerDown, { capture: true, signal });
  document.addEventListener('visibilitychange', onVisibilityChange, { signal });
  view?.addEventListener?.('blur', onInterrupt, { signal });
  signal?.addEventListener?.('abort', dispose, { once: true });

  return {
    dispose,
    isHolding: () => holding,
    isRecording: () => recording
  };
}
