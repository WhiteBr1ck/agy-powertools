// Collapsed sidebar 48px Icon Rail & hover floating overlay for Antigravity.

export const SIDEBAR_RAIL_WIDTH = 48;
export const SIDEBAR_RAIL_DEFAULT_FLYOUT_WIDTH = 256;
const MIN_FLYOUT_WIDTH = 200;
const MAX_FLYOUT_WIDTH = 480;
const OPEN_DELAY_MS = 100;
const CLOSE_DELAY_MS = 220;
const COLLAPSE_COOLDOWN_MS = 350;
const STYLE_ATTR = 'data-agy-sidebar-rail-style';
const HTML_ATTR = 'data-agy-sidebar-rail';

const SIDEBAR_NAV_SELECTOR = '[role="navigation"][aria-label="Sidebar"], [role="navigation"][data-agy-original-aria-label="Sidebar"]';
const PORTALED_POPUP_SELECTOR = [
  '[role="menu"]',
  '[data-testid="agy-account-popover"]',
  '[data-radix-popper-content-wrapper]',
  '[data-base-ui-portal] [role="menu"]',
  '[data-base-ui-portal] [role="listbox"]',
  '[data-base-ui-portal] [role="dialog"]'
].join(', ');

function clampFlyoutWidth(width) {
  if (!Number.isFinite(width) || width <= 0) return SIDEBAR_RAIL_DEFAULT_FLYOUT_WIDTH;
  return Math.max(MIN_FLYOUT_WIDTH, Math.min(MAX_FLYOUT_WIDTH, Math.round(width)));
}

function querySidebarElements(doc) {
  if (!doc?.querySelector) return { split: null, slot: null, inner: null, sheet: null, nav: null };
  const split = doc.querySelector('[data-testid="sidebar-split"]');
  const slot = split?.firstElementChild || null;
  const inner = slot?.firstElementChild || null;
  const sheet = split?.querySelector?.('.agy-sheet') || doc.querySelector('.agy-sheet') || null;
  const nav = slot?.querySelector?.(SIDEBAR_NAV_SELECTOR)
    || slot?.querySelector?.('[data-testid="sidebar-navigation-items"]')?.closest?.('[role="navigation"], .bg-sidebar')
    || null;
  return { split, slot, inner, sheet, nav };
}

function isSidebarNativelyCollapsed(slot, sheet) {
  if (!slot) return false;
  if (sheet?.getAttribute?.('data-sidebar-closed') === 'true') return true;
  return slot.style?.width === '0px' && slot.style?.visibility === 'hidden';
}

function isElementVisible(doc, el) {
  if (!el || !el.isConnected) return false;
  const win = doc?.defaultView;
  if (typeof win?.getComputedStyle === 'function') {
    const cs = win.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
  }
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  return true;
}

export function isSidebarHoverRailLocked(doc, nav) {
  if (!doc) return false;
  const active = doc.activeElement;
  if (active && nav?.contains?.(active) && active.matches?.('input, textarea, [contenteditable="true"]')) {
    return true;
  }
  if (nav?.querySelectorAll) {
    const expandedTriggers = nav.querySelectorAll('[aria-haspopup][aria-expanded="true"]');
    for (const trigger of expandedTriggers) {
      if (trigger?.getAttribute?.('data-testid') === 'project-header') continue;
      if (trigger?.isConnected) return true;
    }
  }
  if (doc.querySelectorAll) {
    const popups = doc.querySelectorAll(PORTALED_POPUP_SELECTOR);
    for (const popup of popups) {
      if (popup && (!nav || !nav.contains(popup)) && isElementVisible(doc, popup)) {
        return true;
      }
    }
  }
  return false;
}

function buildRailStylesheet() {
  return `
    html[${HTML_ATTR}] [data-testid="sidebar-split"] > :first-child {
      width: var(--agy-rail-width, ${SIDEBAR_RAIL_WIDTH}px) !important;
      min-width: var(--agy-rail-width, ${SIDEBAR_RAIL_WIDTH}px) !important;
      overflow: visible !important;
      visibility: visible !important;
      background: var(--shell-canvas, var(--sidebar, var(--background))) !important;
      z-index: 48 !important;
    }
    html[${HTML_ATTR}] .agy-layout-vars {
      --sidebar-width: var(--agy-rail-width, ${SIDEBAR_RAIL_WIDTH}px) !important;
    }
    html[${HTML_ATTR}] .agy-sheet[data-sidebar-closed] [data-main-content-body],
    html[${HTML_ATTR}] .agy-sheet[data-sidebar-closed] [data-main-content-body] .agy-layout-vars,
    html[${HTML_ATTR}] .agy-sheet[data-sidebar-closed][data-side-panel-maximized] [data-side-panel-body],
    html[${HTML_ATTR}] .agy-sheet[data-sidebar-closed][data-side-panel-maximized] [data-side-panel-body] .agy-layout-vars {
      --card-gap-left: 0px !important;
    }
    html[${HTML_ATTR}] .agy-sheet[data-sheet-inset][data-sidebar-closed] .agy-floating-composer-host {
      left: 0px !important;
    }
    html[${HTML_ATTR}] [data-testid="sidebar-split"] > :first-child [role="navigation"] {
      position: relative !important;
      padding-bottom: calc(var(--card-gap, 8px) + 8px) !important;
    }
    html[${HTML_ATTR}] [data-testid="sidebar-split"] > :first-child [role="navigation"] > :first-child {
      pointer-events: none !important;
      background: transparent !important;
    }
    html[${HTML_ATTR}] [data-testid="sidebar-split"] > :first-child [role="navigation"] > :nth-child(2) {
      padding-top: 6px;
    }

    /* Collapsed 48px Icon Rail */
    html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child > :first-child {
      width: var(--agy-rail-width, ${SIDEBAR_RAIL_WIDTH}px) !important;
      left: 0 !important;
      top: 0 !important;
      height: 100% !important;
      overflow: hidden !important;
      visibility: visible !important;
      pointer-events: auto !important;
      z-index: 48 !important;
    }
    html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child [data-testid="sidebar-navigation-items"] :is(a, button) {
      position: relative !important;
      flex-grow: 0 !important;
      gap: 0 !important;
      width: 32px !important;
      min-width: 32px !important;
      max-width: 32px !important;
      padding-inline: 8px !important;
      overflow: hidden !important;
    }
    html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child [data-testid="sidebar-navigation-items"] :is(a, button) > span.truncate {
      opacity: 0 !important;
      width: 0 !important;
      max-width: 0 !important;
      overflow: hidden !important;
      pointer-events: none !important;
    }
    html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child [data-testid="agy-sidebar-update-badge"] {
      position: absolute !important;
      top: 5px !important;
      right: 5px !important;
      width: 6px !important;
      height: 6px !important;
      min-width: 6px !important;
      padding: 0 !important;
      margin: 0 !important;
      border-radius: 9999px !important;
      font-size: 0 !important;
      line-height: 0 !important;
      overflow: hidden !important;
      background: var(--primary, #2F75C3) !important;
      border: 0 !important;
    }
    html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child [data-agy-powertools-root="sidebar-running-group"] {
      max-height: 0 !important;
      opacity: 0 !important;
      overflow: hidden !important;
      margin: 0 !important;
      padding: 0 !important;
      pointer-events: none !important;
    }
    html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child [role="navigation"] > .overflow-y-auto {
      opacity: 0 !important;
      pointer-events: none !important;
      overflow: hidden !important;
    }
    html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child [data-testid="settings-button"] {
      flex-grow: 0 !important;
      gap: 0 !important;
      width: 32px !important;
      min-width: 32px !important;
      max-width: 32px !important;
      padding-inline: 8px !important;
      overflow: hidden !important;
    }
    html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child [data-testid="settings-button"] > span.truncate {
      opacity: 0 !important;
      width: 0 !important;
      max-width: 0 !important;
      overflow: hidden !important;
      pointer-events: none !important;
    }
    html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child [data-testid="agy-account-switcher-trigger"] {
      width: 32px !important;
      min-width: 32px !important;
      max-width: 32px !important;
      padding: 2px !important;
      gap: 0 !important;
      justify-content: center !important;
      overflow: hidden !important;
    }
    html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child [data-testid="agy-account-switcher-trigger"] > :not(.pt-acct-avatar) {
      display: none !important;
    }

    /* Floating Hover Overlay */
    html[${HTML_ATTR}="floating"] [data-testid="sidebar-split"] > :first-child > :first-child {
      width: var(--agy-rail-flyout-width, ${SIDEBAR_RAIL_DEFAULT_FLYOUT_WIDTH}px) !important;
      left: 0 !important;
      top: 0 !important;
      height: 100% !important;
      overflow: visible !important;
      visibility: visible !important;
      pointer-events: none !important;
      z-index: 48 !important;
    }
    html[${HTML_ATTR}="floating"] [data-testid="sidebar-split"] > :first-child [role="navigation"] {
      background: transparent !important;
      pointer-events: auto !important;
      clip-path: inset(var(--agy-rail-top-offset, 40px) -36px var(--card-gap, 8px) 0) !important;
    }
    html[${HTML_ATTR}="floating"] [data-testid="sidebar-split"] > :first-child [role="navigation"] > :not(:first-child) {
      position: relative;
      z-index: 1;
      pointer-events: auto;
    }
    html[${HTML_ATTR}="floating"] [data-testid="sidebar-split"] > :first-child [role="navigation"]::before {
      content: "";
      position: absolute;
      top: var(--agy-rail-top-offset, 40px);
      left: 0;
      right: 0;
      bottom: var(--card-gap, 8px);
      border-radius: 0 var(--card-radius, 12px) var(--card-radius, 12px) 0;
      background: var(--sidebar, var(--shell-canvas, var(--background)));
      border: 1px solid var(--card-edge, var(--border));
      border-left: 0;
      box-shadow: var(--peek-shadow, 8px 0 28px -6px rgb(0 0 0 / 0.22));
      z-index: 0;
      pointer-events: auto;
    }
    html[${HTML_ATTR}="floating"] [data-testid="sidebar-split"] > :first-child [role="navigation"] > .overflow-y-auto {
      opacity: 1 !important;
      pointer-events: auto !important;
    }

    @media (prefers-reduced-motion: no-preference) {
      html[${HTML_ATTR}="floating"] [data-testid="sidebar-split"] > :first-child > :first-child {
        transition: width 200ms cubic-bezier(0.22, 1, 0.36, 1) !important;
      }
      html[${HTML_ATTR}="collapsed"] [data-testid="sidebar-split"] > :first-child > :first-child {
        transition: width 160ms cubic-bezier(0.4, 0, 1, 1) !important;
      }
      html[${HTML_ATTR}] [data-testid="sidebar-split"] > :first-child [role="navigation"] > .overflow-y-auto {
        transition: opacity 160ms ease;
      }
    }
    body[data-has-browser-hole="true"] [data-testid="sidebar-split"] > :first-child > :first-child,
    body[data-has-browser-hole="true"] [data-testid="sidebar-split"] > :first-child [role="navigation"] > .overflow-y-auto {
      transition: none !important;
    }
    html[${HTML_ATTR}] body[data-has-browser-hole="true"]:not([data-has-three-layer-browser-hole="true"]) .agy-floating-composer-host:not(:has([data-testid="aux-pane-floating-composer"][data-mode="expanded"])),
    html[${HTML_ATTR}="floating"] body:not([data-has-three-layer-browser-hole="true"]) .agy-sheet:has([data-side-panel-body] [data-browser-hole]:not([data-browser-hole="false"])) .agy-floating-composer-host:not(:has([data-testid="aux-pane-floating-composer"][data-mode="expanded"])) {
      visibility: hidden !important;
      opacity: 0 !important;
      pointer-events: none !important;
      transition: none !important;
    }
  `;
}

export function createSidebarHoverRail(doc, opts = {}) {
  if (!doc?.documentElement || !doc?.head) return null;
  const win = doc.defaultView || (typeof globalThis.window !== 'undefined' ? globalThis.window : null);
  const controller = new AbortController();
  const signal = controller.signal;
  if (opts.signal) {
    if (opts.signal.aborted) {
      controller.abort();
      return { sync() {}, dispose() {} };
    }
    opts.signal.addEventListener('abort', () => dispose(), { once: true });
  }

  let disposed = false;
  let mode = ''; // '' | 'collapsed' | 'floating'
  let wasCollapsed = false;
  let lastCollapsedAt = 0;
  let lastExpandedWidth = SIDEBAR_RAIL_DEFAULT_FLYOUT_WIDTH;
  let lastTopOffset = 40;
  let openTimer = null;
  let closeTimer = null;
  let syncRaf = null;
  let styleEl = null;
  let occluderTarget = null;
  let prevOccluderAttr = null;
  let observer = null;

  const isEnabled = () => (typeof opts.enabled === 'function' ? Boolean(opts.enabled()) : opts.enabled !== false);

  const cancelPendingOpen = () => {
    if (openTimer !== null) {
      clearTimeout(openTimer);
      openTimer = null;
    }
  };

  const clearTimers = () => {
    cancelPendingOpen();
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  };

  const ensureStyle = () => {
    if (styleEl && styleEl.isConnected) return styleEl;
    const existing = doc.querySelector?.(`style[${STYLE_ATTR}]`);
    if (existing) {
      styleEl = existing;
      return styleEl;
    }
    styleEl = doc.createElement('style');
    styleEl.setAttribute(STYLE_ATTR, '');
    styleEl.textContent = buildRailStylesheet();
    doc.head.appendChild(styleEl);
    return styleEl;
  };

  const removeStyle = () => {
    if (styleEl) {
      styleEl.remove?.();
      styleEl = null;
    }
    const leftovers = doc.querySelectorAll?.(`style[${STYLE_ATTR}]`) || [];
    for (const node of leftovers) node.remove?.();
  };

  const restoreOccluder = () => {
    if (!occluderTarget) return;
    if (prevOccluderAttr === null) occluderTarget.removeAttribute?.('data-browser-occluder');
    else occluderTarget.setAttribute?.('data-browser-occluder', prevOccluderAttr);
    occluderTarget = null;
    prevOccluderAttr = null;
  };

  const applyOccluder = target => {
    if (!target) {
      restoreOccluder();
      return;
    }
    if (occluderTarget === target) return;
    restoreOccluder();
    occluderTarget = target;
    prevOccluderAttr = target.hasAttribute?.('data-browser-occluder')
      ? target.getAttribute('data-browser-occluder')
      : null;
    target.setAttribute?.('data-browser-occluder', 'true');
  };

  const setRootVars = () => {
    const rootStyle = doc.documentElement.style;
    rootStyle?.setProperty?.('--agy-rail-width', `${SIDEBAR_RAIL_WIDTH}px`);
    rootStyle?.setProperty?.('--agy-rail-flyout-width', `${lastExpandedWidth}px`);
    rootStyle?.setProperty?.('--agy-rail-top-offset', `${lastTopOffset}px`);
  };

  const clearRootAttrs = () => {
    doc.documentElement.removeAttribute?.(HTML_ATTR);
    const rootStyle = doc.documentElement.style;
    rootStyle?.removeProperty?.('--agy-rail-width');
    rootStyle?.removeProperty?.('--agy-rail-flyout-width');
    rootStyle?.removeProperty?.('--agy-rail-top-offset');
  };

  const applyMode = (nextMode, navEl) => {
    if (disposed) return;
    if (!nextMode) {
      mode = '';
      restoreOccluder();
      clearRootAttrs();
      return;
    }
    ensureStyle();
    setRootVars();
    mode = nextMode;
    doc.documentElement.setAttribute?.(HTML_ATTR, nextMode);
    if (nextMode === 'floating') applyOccluder(navEl);
    else restoreOccluder();
  };

  const isPointerInFloatingSurface = event => {
    if (!event || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return false;
    const { inner } = querySidebarElements(doc);
    if (inner?.getBoundingClientRect) {
      const rect = inner.getBoundingClientRect();
      if (
        rect.width > 0 &&
        event.clientX >= rect.left - 4 &&
        event.clientX <= rect.right + 10 &&
        event.clientY >= lastTopOffset - 6 &&
        event.clientY <= rect.bottom + 4
      ) {
        return true;
      }
    }
    const target = event.target;
    if (target?.closest?.(PORTALED_POPUP_SELECTOR) || target?.closest?.('[data-base-ui-portal]')) {
      return true;
    }
    return false;
  };

  const scheduleOpen = (delayMs = OPEN_DELAY_MS) => {
    if (disposed || mode !== 'collapsed') return;
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (openTimer !== null) return;
    openTimer = setTimeout(() => {
      openTimer = null;
      if (disposed || !isEnabled() || mode !== 'collapsed') return;
      const { slot, sheet, nav } = querySidebarElements(doc);
      if (!isSidebarNativelyCollapsed(slot, sheet)) return;
      applyMode('floating', nav);
    }, delayMs);
  };

  const scheduleClose = (delayMs = CLOSE_DELAY_MS) => {
    if (disposed || mode !== 'floating') return;
    cancelPendingOpen();
    if (closeTimer !== null) return;
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (disposed || mode !== 'floating') return;
      const { slot, sheet, nav } = querySidebarElements(doc);
      if (!isSidebarNativelyCollapsed(slot, sheet)) {
        applyMode('', null);
        return;
      }
      if (isSidebarHoverRailLocked(doc, nav)) return;
      applyMode('collapsed', nav);
    }, delayMs);
  };

  const closeImmediately = () => {
    clearTimers();
    if (disposed || mode !== 'floating') return;
    const { slot, sheet, nav } = querySidebarElements(doc);
    if (!isSidebarNativelyCollapsed(slot, sheet)) {
      applyMode('', null);
      return;
    }
    applyMode('collapsed', nav);
  };

  const sync = () => {
    if (disposed) return;
    if (!isEnabled()) {
      clearTimers();
      wasCollapsed = false;
      applyMode('', null);
      removeStyle();
      return;
    }

    const { slot, sheet, nav } = querySidebarElements(doc);
    if (!slot || !nav) {
      clearTimers();
      wasCollapsed = false;
      applyMode('', null);
      return;
    }

    const headerHeight = Number(nav.firstElementChild?.getBoundingClientRect?.()?.height || 0);
    if (Number.isFinite(headerHeight) && headerHeight >= 24 && headerHeight <= 72) {
      lastTopOffset = Math.round(headerHeight);
    }

    const collapsed = isSidebarNativelyCollapsed(slot, sheet);
    if (!collapsed) {
      const slotWidth = Number(slot.getBoundingClientRect?.()?.width || 0);
      if (slotWidth >= 180 && slotWidth <= 520) {
        lastExpandedWidth = clampFlyoutWidth(slotWidth);
      }
      wasCollapsed = false;
      clearTimers();
      applyMode('', null);
      return;
    }

    if (!wasCollapsed) {
      wasCollapsed = true;
      lastCollapsedAt = Date.now();
      clearTimers();
      applyMode('collapsed', nav);
      return;
    }

    if (mode !== 'floating') {
      applyMode('collapsed', nav);
    } else {
      setRootVars();
      applyOccluder(nav);
    }
  };

  const scheduleSync = () => {
    if (disposed || syncRaf !== null) return;
    if (typeof win?.requestAnimationFrame === 'function') {
      syncRaf = win.requestAnimationFrame(() => {
        syncRaf = null;
        sync();
      });
    } else {
      syncRaf = setTimeout(() => {
        syncRaf = null;
        sync();
      }, 0);
    }
  };

  const onPointerMove = event => {
    if (disposed || !isEnabled()) return;
    if (event?.pointerType === 'touch') return;
    if (mode === 'collapsed') {
      if (Date.now() - lastCollapsedAt < COLLAPSE_COOLDOWN_MS) return;
      const { slot } = querySidebarElements(doc);
      if (!slot || !slot.contains?.(event.target)) {
        if (openTimer !== null) {
          clearTimeout(openTimer);
          openTimer = null;
        }
        return;
      }
      if (
        Number.isFinite(event.clientX) &&
        Number.isFinite(event.clientY) &&
        event.clientX >= 0 &&
        event.clientX <= SIDEBAR_RAIL_WIDTH + 4 &&
        event.clientY >= lastTopOffset - 4
      ) {
        scheduleOpen(OPEN_DELAY_MS);
      } else if (openTimer !== null) {
        clearTimeout(openTimer);
        openTimer = null;
      }
      return;
    }
    if (mode === 'floating') {
      if (isPointerInFloatingSurface(event)) {
        if (closeTimer !== null) {
          clearTimeout(closeTimer);
          closeTimer = null;
        }
      } else {
        scheduleClose(CLOSE_DELAY_MS);
      }
    }
  };

  const onDragEnter = event => {
    if (disposed || !isEnabled() || mode !== 'collapsed') return;
    const { slot, sheet, nav } = querySidebarElements(doc);
    if (!slot || !slot.contains?.(event.target)) return;
    if (!isSidebarNativelyCollapsed(slot, sheet)) return;
    clearTimers();
    applyMode('floating', nav);
  };

  const onFocusIn = event => {
    if (disposed || !isEnabled() || mode !== 'collapsed') return;
    const { nav, slot, sheet } = querySidebarElements(doc);
    if (!nav || !nav.contains?.(event.target)) return;
    if (!isSidebarNativelyCollapsed(slot, sheet)) return;
    let focusVisible = false;
    try { focusVisible = Boolean(event.target?.matches?.(':focus-visible')); } catch {}
    if (focusVisible) {
      clearTimers();
      applyMode('floating', nav);
    }
  };

  const onFocusOut = () => {
    if (disposed || mode !== 'floating') return;
    setTimeout(() => {
      if (disposed || mode !== 'floating') return;
      const { nav } = querySidebarElements(doc);
      const active = doc.activeElement;
      if (active && nav?.contains?.(active)) return;
      if (isSidebarHoverRailLocked(doc, nav)) return;
      scheduleClose(CLOSE_DELAY_MS);
    }, 40);
  };

  const onKeyDown = event => {
    if (disposed || mode !== 'floating' || event?.key !== 'Escape') return;
    const { nav } = querySidebarElements(doc);
    if (isSidebarHoverRailLocked(doc, nav)) return;
    const active = doc.activeElement;
    if (active && nav?.contains?.(active) && active.matches?.('input, textarea, [contenteditable="true"]')) return;
    closeImmediately();
  };

  const onPointerDown = event => {
    if (disposed || mode !== 'floating') return;
    if (isPointerInFloatingSurface(event)) return;
    const { nav } = querySidebarElements(doc);
    if (isSidebarHoverRailLocked(doc, nav)) {
      setTimeout(() => {
        if (disposed || mode !== 'floating') return;
        const { nav: nextNav } = querySidebarElements(doc);
        if (!isSidebarHoverRailLocked(doc, nextNav)) closeImmediately();
      }, 60);
      return;
    }
    closeImmediately();
  };

  const onWindowBlur = () => {
    if (disposed) return;
    cancelPendingOpen();
    if (mode !== 'floating') return;
    const { nav } = querySidebarElements(doc);
    if (!isSidebarHoverRailLocked(doc, nav)) scheduleClose(CLOSE_DELAY_MS);
  };

  const onDocMouseLeave = event => {
    if (disposed) return;
    if (event?.relatedTarget) return;
    cancelPendingOpen();
    if (mode !== 'floating') return;
    const { nav } = querySidebarElements(doc);
    if (!isSidebarHoverRailLocked(doc, nav)) scheduleClose(CLOSE_DELAY_MS);
  };

  doc.addEventListener('pointermove', onPointerMove, { passive: true, signal });
  doc.addEventListener('dragenter', onDragEnter, { capture: true, passive: true, signal });
  doc.addEventListener('focusin', onFocusIn, { capture: true, passive: true, signal });
  doc.addEventListener('focusout', onFocusOut, { capture: true, passive: true, signal });
  doc.addEventListener('keydown', onKeyDown, { capture: true, signal });
  doc.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true, signal });
  doc.documentElement.addEventListener('mouseleave', onDocMouseLeave, { passive: true, signal });
  win?.addEventListener?.('blur', onWindowBlur, { signal });

  if (typeof globalThis.MutationObserver === 'function' && doc.body) {
    observer = new globalThis.MutationObserver(() => {
      scheduleSync();
    });
    observer.observe(doc.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-sidebar-closed', 'style']
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimers();
    if (syncRaf !== null) {
      if (typeof win?.cancelAnimationFrame === 'function') win.cancelAnimationFrame(syncRaf);
      else clearTimeout(syncRaf);
      syncRaf = null;
    }
    observer?.disconnect?.();
    observer = null;
    controller.abort();
    restoreOccluder();
    clearRootAttrs();
    removeStyle();
  }

  sync();
  return {
    sync,
    dispose,
    get mode() { return mode; }
  };
}
