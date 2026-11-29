const AUTO_ALLOW_EXCLUDED_SELECTOR = [
  '[data-agy-powertools-root]',
  '[data-agy-management-page]',
  '[data-testid="agent-response"]',
  '[data-testid="user-input-step"]',
  '[data-markdown-root]',
  '.monaco-editor',
  '.monaco-diff-editor',
  '.cm-editor',
  '.xterm'
].join(',');

const AUTO_ALLOW_OPTION_SELECTOR = 'button,[role="radio"],[role="option"],[role="menuitemradio"],[role="button"],label,[tabindex="0"]';
const AUTO_ALLOW_BUTTON_SELECTOR = 'button,[role="button"]';

const AUTO_ALLOW_SUBMIT_RE = /^(?:submit|提交)(?:\s*[↵↩⏎])?$/i;
const AUTO_ALLOW_SKIP_RE = /^(?:skip|跳过|跳過)$/i;
const AUTO_ALLOW_ONCE_RE = /^(?:yes,\s*allow(?:\s+this\s+(?:time|download|once)|\s+downloads?\s+from\s+.+\s+for\s+this\s+run)?|allow\s+once|是[，,]\s*(?:仅本次允许|僅本次允許|允许此次下载|允許此次下載|本次允许.+|本次允許.+|允许|允許)|允许一次|允許一次)$/i;
const AUTO_ALLOW_SESSION_RE = /^(?:yes,\s*(?:and\s+always\s+)?allow\b.*\b(?:in|for)\s+this\s+conversation\b|yes,\s*save\s+rule\b.*\bin\s+this\s+conversation\b|是[，,]\s*(?:并在本会话中始终允许|並在本會話中始終允許|在本会话中允许|在本會話中允許|在本会话中(?:为.+)?保存(?:此)?规则|在本會話中(?:為.+)?保存(?:此)?規則).*)$/i;
const AUTO_ALLOW_GLOBAL_RE = /^(?:yes,\s*(?:and\s+)?always\s+allow\b|yes,\s*save\s+rule\b.*\bglobally\b|是[，,]\s*(?:并始终允许|並始終允許|始终允许|始終允許|全局(?:为.+)?保存(?:此)?规则|全局(?:為.+)?保存(?:此)?規則))/i;
const AUTO_ALLOW_DENY_TELL_RE = /(?:\(tell\s+the\s+agent\s+what\s+to\s+do\s+instead\)|[（(]\s*(?:告诉智能体改用什么方式处理|告訴智能體改用什麼方式處理)\s*[）)])/i;
const AUTO_ALLOW_DENY_NO_RE = /^(?:no(?:\s*\(|$)|否(?:\s*[（(]|$))/i;
const AUTO_ALLOW_INLINE_ALLOW_RE = /^(?:allow|allow\s+once|yes,\s*allow(?:\s+this\s+time)?|允许|允許|允许一次|允許一次|是[，,]\s*(?:仅本次允许|僅本次允許|允许|允許))$/i;
const AUTO_ALLOW_INLINE_DENY_RE = /^(?:deny|reject|decline|don't\s+allow|拒绝|拒絕|否)$/i;
const AUTO_ALLOW_TURBO_RE = /^turbo(?:\b|$)/i;

function normalizePromptText(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim();
}

function stripOptionNumberPrefix(text) {
  return normalizePromptText(text).replace(/^[1-9](?:[\s.)]+|(?=[A-Za-z\u4e00-\u9fff]))/, '').trim();
}

function readNodeText(el, getOriginalText) {
  if (!el) return '';
  if (typeof getOriginalText === 'function') {
    try {
      const orig = getOriginalText(el);
      if (typeof orig === 'string' && orig.trim()) return normalizePromptText(orig);
    } catch { /* Fall back to textContent. */ }
  }
  return normalizePromptText(el.textContent || '');
}

function isElementDisabled(el) {
  if (!el) return true;
  if (el.disabled === true) return true;
  if (el.getAttribute?.('aria-disabled') === 'true') return true;
  if (el.hasAttribute?.('disabled')) return true;
  return false;
}

function isElementVisible(el) {
  if (!el || el.isConnected === false) return false;
  if (el.hidden === true) return false;
  if (el.getAttribute?.('aria-hidden') === 'true') return false;
  if (el.style?.display === 'none' || el.style?.visibility === 'hidden') return false;
  return true;
}

function isExcludedElement(el) {
  return Boolean(el?.closest?.(AUTO_ALLOW_EXCLUDED_SELECTOR));
}

export function classifyApprovalOptionText(rawText) {
  const clean = stripOptionNumberPrefix(rawText);
  if (!clean) return null;
  if (AUTO_ALLOW_DENY_TELL_RE.test(clean)) return 'deny-strong';
  if (AUTO_ALLOW_SESSION_RE.test(clean)) return 'session';
  if (AUTO_ALLOW_ONCE_RE.test(clean)) return 'once';
  if (AUTO_ALLOW_GLOBAL_RE.test(clean)) return 'global';
  if (AUTO_ALLOW_DENY_NO_RE.test(clean)) return 'deny-weak';
  return null;
}

function isOptionSelected(el) {
  if (!el) return false;
  if (el.getAttribute?.('aria-selected') === 'true') return true;
  if (el.getAttribute?.('aria-checked') === 'true') return true;
  if (el.getAttribute?.('aria-pressed') === 'true') return true;
  if (el.getAttribute?.('data-selected') === 'true') return true;
  if (el.getAttribute?.('data-state') === 'checked' || el.getAttribute?.('data-state') === 'selected') return true;
  const input = el.querySelector?.('input[type="radio"],input[type="checkbox"]');
  if (input?.checked === true) return true;
  return false;
}

function collectApprovalOptions(card, submitBtn, getOriginalText) {
  const raw = [...(card.querySelectorAll?.(AUTO_ALLOW_OPTION_SELECTOR) || [])].filter(el => {
    if (!el || el === submitBtn || submitBtn?.contains?.(el) || el.contains?.(submitBtn)) return false;
    if (!isElementVisible(el) || isExcludedElement(el)) return false;
    const text = readNodeText(el, getOriginalText);
    if (!text || AUTO_ALLOW_SKIP_RE.test(text) || AUTO_ALLOW_SUBMIT_RE.test(text)) return false;
    return classifyApprovalOptionText(text) !== null;
  });
  // Keep innermost matching interactive elements to avoid matching both a row wrapper and its inner button.
  const deduped = raw.filter(el => !raw.some(other => other !== el && el.contains?.(other)));
  return deduped.map(el => {
    const text = readNodeText(el, getOriginalText);
    return {
      el,
      text,
      kind: classifyApprovalOptionText(text),
      selected: isOptionSelected(el),
      disabled: isElementDisabled(el)
    };
  });
}

function isValidCardBoundary(node) {
  if (!node || node.nodeType !== 1) return false;
  const tag = String(node.tagName || '').toUpperCase();
  if (tag === 'BODY' || tag === 'HTML' || tag === 'MAIN') return false;
  if (node.getAttribute?.('data-testid') === 'conversation-view') return false;
  if (node.hasAttribute?.('data-agy-powertools-root') || node.hasAttribute?.('data-agy-management-page')) return false;
  if (node.querySelector?.('[data-testid="agent-response"],[data-testid="user-input-step"]')) return false;
  return true;
}

export function classifyApprovalCard(card, { submitBtn = null, getOriginalText = null } = {}) {
  if (!card || !isElementVisible(card) || isExcludedElement(card)) return null;
  const resolvedSubmit = submitBtn || [...(card.querySelectorAll?.(AUTO_ALLOW_BUTTON_SELECTOR) || [])].find(btn => {
    if (!isElementVisible(btn) || isElementDisabled(btn) || isExcludedElement(btn)) return false;
    return AUTO_ALLOW_SUBMIT_RE.test(readNodeText(btn, getOriginalText));
  }) || null;

  if (resolvedSubmit && !isElementDisabled(resolvedSubmit)) {
    const options = collectApprovalOptions(card, resolvedSubmit, getOriginalText);
    const positive = options.filter(item => (item.kind === 'once' || item.kind === 'session') && !item.disabled);
    const hasDeny = options.some(item => item.kind === 'deny-strong' || item.kind === 'deny-weak');
    if (positive.length > 0 && hasDeny) {
      return {
        mode: 'options',
        card,
        submitBtn: resolvedSubmit,
        options,
        fingerprint: options.map(item => `${item.kind}:${item.text}`).join('|')
      };
    }
  }

  // Fallback: compact inline permission bar with paired Allow and Deny/Reject buttons (no Submit button).
  if (!resolvedSubmit) {
    const buttons = [...(card.querySelectorAll?.(AUTO_ALLOW_BUTTON_SELECTOR) || [])].filter(btn =>
      isElementVisible(btn) && !isElementDisabled(btn) && !isExcludedElement(btn)
    );
    const allowBtn = buttons.find(btn => AUTO_ALLOW_INLINE_ALLOW_RE.test(readNodeText(btn, getOriginalText))) || null;
    const denyBtn = buttons.find(btn => btn !== allowBtn && AUTO_ALLOW_INLINE_DENY_RE.test(readNodeText(btn, getOriginalText))) || null;
    if (allowBtn && denyBtn) {
      return {
        mode: 'inline',
        card,
        allowBtn,
        fingerprint: `inline:${readNodeText(card, getOriginalText).slice(0, 160)}`
      };
    }
  }
  return null;
}

export function selectApprovalOption(match, scope = 'once') {
  if (!match) return null;
  if (match.mode === 'inline') return { kind: 'inline', el: match.allowBtn, selected: false };
  const options = Array.isArray(match.options) ? match.options.filter(item => !item.disabled) : [];
  const onceOption = options.find(item => item.kind === 'once') || null;
  const sessionOption = options.find(item => item.kind === 'session') || null;
  if (scope === 'session') return sessionOption || onceOption || null;
  return onceOption || sessionOption || null;
}

export function findApprovalCards(document, { getOriginalText = null } = {}) {
  if (!document?.querySelectorAll) return [];
  const found = [];
  const seenCards = new Set();

  // 1. Bottom-up search from enabled Submit buttons (primary multi-option permission prompt cards).
  const buttons = [...(document.querySelectorAll(AUTO_ALLOW_BUTTON_SELECTOR) || [])];
  for (const btn of buttons) {
    if (!isElementVisible(btn) || isElementDisabled(btn) || isExcludedElement(btn)) continue;
    const label = readNodeText(btn, getOriginalText);
    if (!AUTO_ALLOW_SUBMIT_RE.test(label)) continue;
    for (let cur = btn.parentElement, depth = 0; cur && depth < 10; cur = cur.parentElement, depth++) {
      if (!isValidCardBoundary(cur)) break;
      if (seenCards.has(cur)) break;
      const match = classifyApprovalCard(cur, { submitBtn: btn, getOriginalText });
      if (match) {
        seenCards.add(cur);
        found.push(match);
        break;
      }
    }
  }

  // 2. Compact inline Allow / Deny permission bars (only outside cards already matched above).
  for (const btn of buttons) {
    if (!isElementVisible(btn) || isElementDisabled(btn) || isExcludedElement(btn)) continue;
    if ([...seenCards].some(card => card.contains?.(btn))) continue;
    const label = readNodeText(btn, getOriginalText);
    if (!AUTO_ALLOW_INLINE_ALLOW_RE.test(label)) continue;
    for (let cur = btn.parentElement, depth = 0; cur && depth < 4; cur = cur.parentElement, depth++) {
      if (!isValidCardBoundary(cur)) break;
      if (seenCards.has(cur)) break;
      const match = classifyApprovalCard(cur, { getOriginalText });
      if (match && match.mode === 'inline') {
        seenCards.add(cur);
        found.push(match);
        break;
      }
    }
  }

  return found;
}

function hasTurboTrigger(container, excludeCard, getOriginalText) {
  if (!container?.querySelectorAll) return false;
  const composerRoots = [
    ...(container.querySelectorAll('.agy-composer-footer') || []),
    ...(container.querySelectorAll('.surface-composer-card') || [])
  ];
  const searchRoots = composerRoots.length ? composerRoots : [container];
  for (const root of searchRoots) {
    if (!isElementVisible(root) || isExcludedElement(root)) continue;
    for (const btn of root.querySelectorAll?.(AUTO_ALLOW_BUTTON_SELECTOR) || []) {
      if (!isElementVisible(btn) || isExcludedElement(btn)) continue;
      if (excludeCard && (btn === excludeCard || excludeCard.contains?.(btn))) continue;
      const text = readNodeText(btn, getOriginalText);
      const aria = normalizePromptText(btn.getAttribute?.('aria-label') || '');
      if (AUTO_ALLOW_TURBO_RE.test(text) || /\bturbo\b/i.test(aria)) return true;
    }
  }
  return false;
}

export function isTurboModeActive(card, document, { getOriginalText = null } = {}) {
  const convView = card?.closest?.('[data-testid="conversation-view"]');
  if (convView) return hasTurboTrigger(convView, card, getOriginalText);

  for (let cur = card?.parentElement, depth = 0; cur && depth < 8; cur = cur.parentElement, depth++) {
    if (cur.querySelector?.('.surface-composer-card, .agy-composer-footer')) {
      return hasTurboTrigger(cur, card, getOriginalText);
    }
  }

  if (document?.querySelectorAll) {
    const composers = [...(document.querySelectorAll('.surface-composer-card') || [])].filter(el => isElementVisible(el) && !isExcludedElement(el));
    if (composers.length) {
      return composers.some(comp => hasTurboTrigger(comp, card, getOriginalText));
    }
  }
  return false;
}

function collectComposerButtons(card, document, getOriginalText) {
  const convView = card?.closest?.('[data-testid="conversation-view"]');
  const scope = convView || document?.body || document;
  if (!scope?.querySelectorAll) return [];
  const roots = [
    ...(scope.querySelectorAll('.agy-composer-footer') || []),
    ...(scope.querySelectorAll('.surface-composer-card') || [])
  ];
  const seen = new Set();
  const out = [];
  for (const root of roots) {
    if (!isElementVisible(root) || isExcludedElement(root)) continue;
    for (const btn of root.querySelectorAll?.(AUTO_ALLOW_BUTTON_SELECTOR) || []) {
      if (!isElementVisible(btn) || isExcludedElement(btn)) continue;
      if (card && (btn === card || card.contains?.(btn))) continue;
      const label = readNodeText(btn, getOriginalText) || normalizePromptText(btn.getAttribute?.('aria-label') || '');
      if (!label || seen.has(label)) continue;
      seen.add(label);
      out.push(label.slice(0, 40));
      if (out.length >= 6) return out;
    }
  }
  return out;
}

function summarizePromptCard(match, getOriginalText) {
  const raw = readNodeText(match?.card, getOriginalText);
  if (!raw) return '';
  let text = raw;
  if (Array.isArray(match?.options)) {
    for (const opt of match.options) {
      if (opt?.text) text = text.replace(opt.text, ' ');
    }
  }
  text = text.replace(/\b(?:Submit|Skip)\b|提交\s*[↵↩⏎]?|跳过|跳過/gi, ' ');
  return normalizePromptText(text).slice(0, 200) || raw.slice(0, 200);
}

export function installAutoAllow(document, {
  getOptions,
  getOriginalText = null,
  signal,
  onApproved = null,
  onEvent = null,
  observeDelayMs = 150,
  submitDelayMs = 50,
  cooldownMs = 900,
  maxAttempts = 3,
  pollIntervalMs = 1000,
  debounceMs = 120
} = {}) {
  if (!document) return { scan() {}, sync() {}, dispose() {}, getLog() { return []; } };
  const stateByCard = new WeakMap();
  const loggedSkipByCard = new WeakMap();
  const pendingTimers = new Set();
  const recentLog = [];
  let observer = null;
  let pollTimer = null;
  let debounceTimer = null;
  let disposed = false;

  const emitEvent = payload => {
    const entry = { ts: new Date().toISOString(), ...payload };
    recentLog.push(entry);
    if (recentLog.length > 50) recentLog.splice(0, recentLog.length - 50);
    try { onEvent?.(entry); } catch {}
  };

  const emitSkipOnce = (match, reason, extra = {}) => {
    const key = `${match.fingerprint}::${reason}`;
    if (loggedSkipByCard.get(match.card) === key) return;
    loggedSkipByCard.set(match.card, key);
    emitEvent({
      event: 'skipped',
      reason,
      mode: match.mode,
      promptSummary: summarizePromptCard(match, getOriginalText),
      ...extra
    });
  };

  const isEnabled = () => {
    if (disposed || signal?.aborted) return false;
    const opts = typeof getOptions === 'function' ? getOptions() : null;
    return Boolean(opts && opts.enabled !== false && opts.autoAllow === true);
  };

  const clearPendingTimers = () => {
    for (const id of pendingTimers) clearTimeout(id);
    pendingTimers.clear();
  };

  const scheduleTimer = (fn, delay) => {
    const id = setTimeout(() => {
      pendingTimers.delete(id);
      if (!disposed && !signal?.aborted) fn();
    }, delay);
    pendingTimers.add(id);
    return id;
  };

  const stopWatchers = () => {
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (observer) { observer.disconnect(); observer = null; }
    clearPendingTimers();
  };

  const attemptApprove = match => {
    if (!isEnabled()) return false;
    const opts = getOptions() || {};
    const turboOnly = opts.autoAllowTurboOnly !== false;
    const scope = opts.autoAllowScope === 'session' ? 'session' : 'once';
    if (turboOnly && !isTurboModeActive(match.card, document, { getOriginalText })) {
      emitSkipOnce(match, 'not-turbo', {
        scope,
        turboOnly,
        composerButtons: collectComposerButtons(match.card, document, getOriginalText)
      });
      return false;
    }

    const chosen = selectApprovalOption(match, scope);
    if (!chosen?.el || !isElementVisible(chosen.el) || isElementDisabled(chosen.el)) {
      emitSkipOnce(match, 'no-option', { scope, turboOnly });
      return false;
    }

    const now = Date.now();
    const prev = stateByCard.get(match.card);
    if (prev && prev.fingerprint === match.fingerprint) {
      if (prev.attempts >= maxAttempts) {
        emitSkipOnce(match, 'max-attempts', { scope, turboOnly, attempts: prev.attempts });
        return false;
      }
      if (now - prev.lastAt < cooldownMs) return false;
    }

    const nextRecord = {
      fingerprint: match.fingerprint,
      attempts: prev && prev.fingerprint === match.fingerprint ? prev.attempts + 1 : 1,
      lastAt: now,
      pending: true
    };
    stateByCard.set(match.card, nextRecord);

    const promptSummary = summarizePromptCard(match, getOriginalText);
    const optionText = readNodeText(chosen.el, getOriginalText).slice(0, 160);

    const notifyApproved = info => {
      try { onApproved?.(info); } catch {}
      emitEvent({
        event: 'approved',
        mode: info.mode,
        scope: info.scope,
        optionKind: info.optionKind || info.mode,
        optionText,
        promptSummary,
        turboOnly,
        attempt: nextRecord.attempts
      });
    };

    const runAction = () => {
      nextRecord.pending = false;
      if (!isEnabled() || !isElementVisible(match.card)) return;
      if (turboOnly && !isTurboModeActive(match.card, document, { getOriginalText })) {
        emitSkipOnce(match, 'not-turbo', {
          scope,
          turboOnly,
          composerButtons: collectComposerButtons(match.card, document, getOriginalText)
        });
        return;
      }
      if (match.mode === 'inline') {
        if (isElementVisible(match.allowBtn) && !isElementDisabled(match.allowBtn)) {
          match.allowBtn.click?.();
          notifyApproved({ mode: 'inline', scope, optionKind: 'inline', card: match.card });
        }
        return;
      }
      if (!isElementVisible(match.submitBtn) || isElementDisabled(match.submitBtn)) return;
      const needsSelect = !isOptionSelected(chosen.el);
      if (needsSelect) {
        chosen.el.click?.();
        scheduleTimer(() => {
          if (!isEnabled() || !isElementVisible(match.card)) return;
          if (isElementVisible(match.submitBtn) && !isElementDisabled(match.submitBtn)) {
            match.submitBtn.click?.();
            notifyApproved({ mode: 'options', scope, optionKind: chosen.kind, card: match.card });
          }
        }, submitDelayMs);
      } else {
        match.submitBtn.click?.();
        notifyApproved({ mode: 'options', scope, optionKind: chosen.kind, card: match.card });
      }
    };

    if (observeDelayMs > 0) scheduleTimer(runAction, observeDelayMs);
    else runAction();
    return true;
  };

  const scan = () => {
    if (!isEnabled()) return 0;
    const matches = findApprovalCards(document, { getOriginalText });
    let scheduled = 0;
    for (const match of matches) {
      const prev = stateByCard.get(match.card);
      if (prev && prev.fingerprint === match.fingerprint && prev.pending) continue;
      if (attemptApprove(match)) scheduled++;
    }
    return scheduled;
  };

  const scheduleScan = () => {
    if (!isEnabled()) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      scan();
    }, debounceMs);
  };

  const startWatchers = () => {
    if (disposed || signal?.aborted) return;
    if (!observer && typeof MutationObserver === 'function' && document.body) {
      observer = new MutationObserver(records => {
        if (!isEnabled()) return;
        if (records.every(record => record.target?.closest?.('[data-agy-powertools-root],[data-agy-management-page]'))) return;
        scheduleScan();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
    if (!pollTimer && pollIntervalMs > 0) {
      pollTimer = setInterval(() => {
        if (!isEnabled()) { stopWatchers(); return; }
        scan();
      }, pollIntervalMs);
    }
  };

  const sync = () => {
    if (isEnabled()) {
      startWatchers();
      scan();
    } else {
      stopWatchers();
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopWatchers();
  };

  signal?.addEventListener?.('abort', dispose, { once: true });
  sync();
  return { scan, sync, dispose, getLog: () => recentLog.slice() };
}
