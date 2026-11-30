// Opt-in fold controls for Antigravity native thinking blocks and MCP tool steps.
// Bundled into the native renderer via lib/native-host.mjs (keep pure `export function` declarations only).

const FOLD_EXCLUDED_ANCESTOR_SELECTOR = [
  '[data-agy-powertools-root]',
  '[data-agy-beta-root]',
  '[data-testid="agy-powertools-page"]',
  '[data-testid="agy-subagent-workspace"]',
  '[data-testid="subagent-tab-conversation"]'
].join(',');

const FOLD_THINKING_SELECTOR = 'button[data-testid="thinking-collapsible-trigger"][aria-expanded]';
const FOLD_MCP_STEP_SELECTOR = '[data-testid="mcp-tool-step"]';
const FOLD_MCP_TRIGGER_SELECTOR = '[role="button"][aria-expanded]';
const FOLD_ACTIVE_OVERLAY_SELECTOR = [
  '[data-testid="agy-quick-popover"]',
  '[data-testid="agy-context-popup"]',
  '[data-testid="agy-stats-popup"]',
  '[data-testid="agy-composer-quota-popover"]',
  '[data-testid="agy-subagent-popover"]',
  '[data-testid="agy-account-popover"]',
  '[data-testid="agy-file-context-menu"]',
  '[data-testid="agy-media-context-menu"]',
  '[data-radix-popper-content-wrapper]',
  '[role="dialog"]',
  '[role="menu"]'
].join(',');

function foldHasBlockingOverlay(document) {
  if (!document || typeof document.querySelectorAll !== 'function') return false;
  for (const el of document.querySelectorAll(FOLD_ACTIVE_OVERLAY_SELECTOR)) {
    if (foldIsVisible(el)) return true;
  }
  return false;
}

function foldFindReactProps(el) {
  if (!el || typeof el !== 'object') return null;
  try {
    for (const key of Object.keys(el)) {
      if (key.startsWith('__reactProps$')) {
        const props = el[key];
        if (props && typeof props === 'object') return props;
      }
    }
  } catch {}
  return null;
}

function foldIsExcluded(el) {
  if (!el || typeof el.closest !== 'function') return true;
  return Boolean(el.closest(FOLD_EXCLUDED_ANCESTOR_SELECTOR));
}

function foldIsVisible(el) {
  if (!el || el.isConnected === false) return false;
  for (let cur = el; cur; cur = cur.parentElement) {
    if (cur.isConnected === false || cur.hidden === true) return false;
    const style = cur.style;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
  }
  return true;
}

function foldIsDisabled(el) {
  if (!el) return true;
  return el.disabled === true || el.getAttribute?.('aria-disabled') === 'true' || el.hasAttribute?.('disabled');
}

function foldFindMcpTrigger(stepEl) {
  if (!stepEl || typeof stepEl.querySelector !== 'function') return null;
  const direct = stepEl.querySelector(`:scope > ${FOLD_MCP_TRIGGER_SELECTOR}`);
  if (direct) return direct;
  const candidates = stepEl.querySelectorAll(FOLD_MCP_TRIGGER_SELECTOR);
  for (const el of candidates) {
    if (el.closest(FOLD_MCP_STEP_SELECTOR) === stepEl) return el;
  }
  return null;
}

function foldIsMcpRunningOrError(stepEl) {
  if (!stepEl || typeof stepEl.querySelector !== 'function') return false;
  if (stepEl.querySelector('.animate-shimmer-text')) return true;
  if (stepEl.querySelector('.fill-red-200, .stroke-red-600')) return true;
  return false;
}

export function installFoldControls(document, {
  getOptions,
  signal,
  debounceMs = 80,
  cooldownMs = 350
} = {}) {
  if (!document) return { scan() { return 0; }, sync() {}, dispose() {} };

  const userCollapsedThinking = new WeakSet();
  const userExpandedMcp = new WeakSet();
  const lastAutoClickAt = new WeakMap();
  let observer = null;
  let debounceTimer = null;
  let disposed = false;
  let programmaticDepth = 0;

  const isAnyEnabled = () => {
    if (disposed || signal?.aborted) return false;
    const opts = typeof getOptions === 'function' ? getOptions() : null;
    return Boolean(opts && opts.enabled !== false && (opts.autoExpandThinking === true || opts.autoCollapseMcp === true));
  };

  // Invoke React's direct click handler without bubbling a native DOM click so open popovers stay open.
  const programmaticClick = el => {
    if (!el) return false;
    programmaticDepth += 1;
    try {
      const reactProps = foldFindReactProps(el);
      if (reactProps && typeof reactProps.onClick === 'function') {
        reactProps.onClick({
          type: 'click',
          target: el,
          currentTarget: el,
          bubbles: false,
          cancelable: true,
          defaultPrevented: false,
          isTrusted: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() {},
          nativeEvent: { isTrusted: false }
        });
        return true;
      }
      if (typeof el.click === 'function') {
        el.click();
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      programmaticDepth = Math.max(0, programmaticDepth - 1);
    }
  };

  const handleUserActivation = event => {
    if (disposed || programmaticDepth > 0) return;
    if (event && event.isTrusted === false) return;
    if (event?.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return;

    const thinkingBtn = target.closest(FOLD_THINKING_SELECTOR);
    if (thinkingBtn && !foldIsExcluded(thinkingBtn)) {
      const expandedBefore = thinkingBtn.getAttribute('aria-expanded') === 'true';
      if (expandedBefore) userCollapsedThinking.add(thinkingBtn);
      else userCollapsedThinking.delete(thinkingBtn);
      return;
    }

    const mcpTrigger = target.closest(FOLD_MCP_TRIGGER_SELECTOR);
    if (mcpTrigger) {
      const mcpStep = mcpTrigger.closest(FOLD_MCP_STEP_SELECTOR);
      if (mcpStep && !foldIsExcluded(mcpStep) && foldFindMcpTrigger(mcpStep) === mcpTrigger) {
        const expandedBefore = mcpTrigger.getAttribute('aria-expanded') === 'true';
        if (expandedBefore) userExpandedMcp.delete(mcpTrigger);
        else userExpandedMcp.add(mcpTrigger);
      }
    }
  };

  const scan = () => {
    if (!isAnyEnabled()) return 0;
    if (foldHasBlockingOverlay(document)) return 0;
    const opts = getOptions() || {};
    const now = Date.now();
    let acted = 0;

    if (opts.autoExpandThinking === true && typeof document.querySelectorAll === 'function') {
      const buttons = document.querySelectorAll(FOLD_THINKING_SELECTOR);
      for (const btn of buttons) {
        if (foldIsExcluded(btn) || !foldIsVisible(btn) || foldIsDisabled(btn)) continue;
        if (btn.getAttribute('aria-expanded') !== 'false') continue;
        if (userCollapsedThinking.has(btn)) continue;
        const prevAt = lastAutoClickAt.get(btn) || 0;
        if (now - prevAt < cooldownMs) continue;
        lastAutoClickAt.set(btn, now);
        if (programmaticClick(btn)) acted += 1;
      }
    }

    if (opts.autoCollapseMcp === true && typeof document.querySelectorAll === 'function') {
      const mode = opts.autoCollapseMcpMode === 'done' ? 'done' : 'always';
      const steps = document.querySelectorAll(FOLD_MCP_STEP_SELECTOR);
      for (const step of steps) {
        if (foldIsExcluded(step) || !foldIsVisible(step)) continue;
        const trigger = foldFindMcpTrigger(step);
        if (!trigger || !foldIsVisible(trigger) || foldIsDisabled(trigger)) continue;
        if (trigger.getAttribute('aria-expanded') !== 'true') continue;
        if (userExpandedMcp.has(trigger)) continue;
        if (mode === 'done' && foldIsMcpRunningOrError(step)) continue;
        const prevAt = lastAutoClickAt.get(trigger) || 0;
        if (now - prevAt < cooldownMs) continue;
        lastAutoClickAt.set(trigger, now);
        if (programmaticClick(trigger)) acted += 1;
      }
    }

    return acted;
  };

  const scheduleScan = () => {
    if (!isAnyEnabled() || debounceTimer !== null) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (isAnyEnabled()) scan();
    }, debounceMs);
  };

  const stopWatchers = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  };

  const startWatchers = () => {
    if (observer || !document.body || typeof MutationObserver !== 'function') return;
    observer = new MutationObserver(records => {
      if (!isAnyEnabled()) return;
      const relevant = records.some(record => {
        if (!record.target?.closest?.(FOLD_EXCLUDED_ANCESTOR_SELECTOR)) return true;
        return Array.from(record.removedNodes || []).some(node => node?.nodeType === 1 && (node.matches?.(FOLD_ACTIVE_OVERLAY_SELECTOR) || node.querySelector?.(FOLD_ACTIVE_OVERLAY_SELECTOR)));
      });
      if (relevant) scheduleScan();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded', 'class']
    });
  };

  const listenerOpts = signal ? { capture: true, passive: true, signal } : { capture: true, passive: true };
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('click', handleUserActivation, listenerOpts);
    document.addEventListener('keydown', handleUserActivation, listenerOpts);
  }

  const sync = () => {
    if (!isAnyEnabled()) {
      stopWatchers();
      return;
    }
    startWatchers();
    scan();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopWatchers();
    if (!signal && typeof document.removeEventListener === 'function') {
      document.removeEventListener('click', handleUserActivation, true);
      document.removeEventListener('keydown', handleUserActivation, true);
    }
  };

  if (signal) {
    if (signal.aborted) dispose();
    else signal.addEventListener('abort', dispose, { once: true });
  }

  sync();
  return { scan, sync, dispose };
}
