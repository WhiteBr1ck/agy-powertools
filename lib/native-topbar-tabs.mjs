// Unified top-bar tab switcher between full-screen conversation and maximized side panel.

const TOPBAR_STYLE_ATTR = 'data-agy-topbar-tabs-style';
const TOPBAR_HTML_ATTR = 'data-agy-unified-topbar';
const TOPBAR_VIEW_ATTR = 'data-agy-topbar-view';
const TOPBAR_BODY_HIDDEN_CLS = 'agy-utab-body-hidden';
const TOPBAR_INSTANT_ATTR = 'data-agy-utab-instant';
const TOPBAR_PENDING_CHAT_ATTR = 'data-agy-utab-pending-chat';
const TOPBAR_CONV_SLOT_ATTR = 'data-agy-topbar-conv-slot';
const TOPBAR_TABS_SLOT_ATTR = 'data-agy-topbar-tabs-slot';
const CONVERSATION_OPEN_SETTLE_MS = 1500;

const TOPBAR_AUX_TAB_BASE = 'agy-aux-tab group relative flex shrink-0 min-w-12 max-w-full items-center overflow-hidden rounded-lg';
const TOPBAR_AUX_TAB_ACTIVE = `${TOPBAR_AUX_TAB_BASE} bg-secondary text-foreground`;
const TOPBAR_AUX_TAB_INACTIVE = `${TOPBAR_AUX_TAB_BASE} text-secondary-foreground hover:bg-secondary/75 hover:text-foreground`;
const TOPBAR_AUX_BTN_CLS = 'flex min-w-0 cursor-pointer items-center border-none bg-transparent py-1 text-left text-inherit outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary grow gap-1 pl-1.5 pr-2';
const TOPBAR_AUX_TITLE_CLS = 'agy-aux-tab-title min-w-0 whitespace-nowrap max-w-[200px] truncate grow';
const TOPBAR_HOVER_WRAP_CLS = 'can-hover:opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 group-has-[:focus-visible]:opacity-100 has-[:focus-visible]:opacity-100 agy-hover-actions pointer-events-none absolute top-0 bottom-0 right-0 flex items-center pr-[4.5px] pl-4 rounded-r-lg z-10';
const TOPBAR_HOVER_CLOSE_CLS = 'pointer-events-auto flex items-center justify-center w-[19px] h-[19px] rounded-full text-muted-foreground hover:text-foreground hover:bg-border cursor-pointer border-none bg-transparent outline-none focus-visible:ring-1 focus-visible:ring-primary';
const TOPBAR_NEW_TAB_BTN_CLS = 'agy-button agy-button-icon inline-flex items-center font-medium transition-colors select-none outline-none cursor-pointer justify-center disabled:opacity-50 h-6 w-6 shrink-0 flex items-center justify-center rounded-md group bg-transparent text-secondary-foreground hover:text-foreground hover:bg-secondary focus-visible:text-foreground focus-visible:bg-secondary';

const TOPBAR_ICON_CHAT = 'M260-400h440v-60H260v60Zm0-120h440v-60H260v60Zm0-120h440v-60H260v60ZM140-100q-24.75 0-42.37-17.63T80-160v-640q0-24.75 17.63-42.37T140-860h680q24.75 0 42.37 17.63T880-800v520q0 24.75-17.63 42.37T820-220H240L140-100Zm75-180h605v-520H140v595l75-75Zm-75 0v-520 520Z';
const TOPBAR_ICON_CLOSE = 'M480-437.85L277.08-234.92q-8.31,8.31-20.88,8.5t-21.27-8.5T226.23-256t8.69-21.08L437.85-480L234.92-682.92q-8.31-8.31-8.5-20.88t8.5-21.27T256-733.77t21.08,8.69L480-522.15L682.92-725.08q8.31-8.31 20.88-8.5t21.27,8.5T733.77-704t-8.69,21.08L522.15-480L725.08-277.08q8.31,8.31 8.5,20.88t-8.5,21.27T704-226.23t-21.08-8.69L480-437.85Z';
const TOPBAR_ICON_PLUS = 'M450-450H250q-12.75,0-21.37-8.63T220-480.01t8.62-21.37T250-510H450V-710q0-12.75 8.63-21.37T480.01-740t21.37,8.62T510-710v200H710q12.75,0 21.37,8.63T740-479.99t-8.62,21.37T710-450H510v200q0,12.75-8.63,21.37T479.99-220t-21.37-8.62T450-250V-450Z';

function getOriginalAriaLabel(el) {
  if (!el?.getAttribute) return '';
  return el.getAttribute('data-agy-original-aria-label') || el.getAttribute('aria-label') || '';
}

export function extractConversationTitle(doc) {
  if (!doc?.querySelectorAll) return { title: '', project: '' };
  const segments = [...doc.querySelectorAll('[data-main-content-header] [data-testid="breadcrumb-segment"]')];
  let title = '';
  let project = '';
  for (const seg of segments) {
    const aria = getOriginalAriaLabel(seg);
    const text = String(seg.textContent || '').trim();
    if (/^Project:/i.test(aria)) {
      project = text || aria.replace(/^Project:\s*/i, '').trim();
    } else if (/^Conversation:/i.test(aria)) {
      title = text || aria.replace(/^Conversation:\s*/i, '').trim();
    }
  }
  if (!title && segments.length > 1) {
    const last = segments[segments.length - 1];
    const aria = getOriginalAriaLabel(last);
    if (!/^Project:/i.test(aria)) {
      title = String(last.textContent || '').trim();
    }
  }
  if (!title && doc.querySelector) {
    const pathname = String(doc.defaultView?.location?.pathname || globalThis.location?.pathname || '');
    if (/^\/c\/[^/]+/.test(pathname)) {
      const selectedLink = doc.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"] a');
      if (selectedLink) {
        title = String(selectedLink.textContent || '').trim() || getOriginalAriaLabel(selectedLink).trim();
      }
    }
  }
  return { title, project };
}

export function readNativeSidePanelTabs(strip) {
  if (!strip?.querySelectorAll) return [];
  const rawTabs = [...strip.querySelectorAll('.agy-aux-tab')];
  const activeAttr = strip.getAttribute?.('data-active-tab-id') || '';
  const out = [];
  for (const tabEl of rawTabs) {
    if (tabEl.hasAttribute?.(TOPBAR_CONV_SLOT_ATTR)) continue;
    const selectBtn = tabEl.querySelector?.('button[data-tab-id]');
    if (!selectBtn) continue;
    const id = String(selectBtn.getAttribute?.('data-tab-id') || '').trim();
    if (!id) continue;
    const title = String(selectBtn.getAttribute?.('title') || selectBtn.textContent || '').trim() || 'Tab';
    const closeBtn = tabEl.querySelector?.('button:not([data-tab-id])') || null;
    const img = selectBtn.querySelector?.('img') || null;
    const svg = img ? null : (selectBtn.querySelector?.('svg') || null);
    const symbol = (img || svg) ? null : (selectBtn.querySelector?.('.google-symbols') || null);
    let iconSig = '';
    let iconNode = null;
    if (img) {
      const src = String(img.getAttribute?.('src') || '');
      iconSig = `img:${src}`;
      iconNode = img;
    } else if (svg) {
      iconSig = `svg:${String(svg.innerHTML || '').slice(0, 120)}`;
      iconNode = svg;
    } else if (symbol) {
      iconSig = `sym:${String(symbol.textContent || '').trim()}`;
      iconNode = symbol;
    }
    const active = Boolean(tabEl.classList?.contains('bg-secondary') || (activeAttr && activeAttr === id));
    out.push({
      id,
      title,
      active,
      closable: Boolean(closeBtn),
      selectBtn,
      closeBtn,
      iconSig,
      iconNode
    });
  }
  return out;
}

function buildTopBarStylesheet() {
  const MC = `:is(html[${TOPBAR_HTML_ATTR}="maximized"][${TOPBAR_VIEW_ATTR}="main-chat"], html[${TOPBAR_PENDING_CHAT_ATTR}="true"]:has(.agy-sheet[data-side-panel-maximized="true"]))`;
  return `
    [${TOPBAR_CONV_SLOT_ATTR}] {
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }
    [${TOPBAR_TABS_SLOT_ATTR}] {
      display: flex;
      align-items: center;
      gap: 2px;
      min-width: 0;
      flex: 1 1 auto;
      overflow: hidden;
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }

    ${MC} .${TOPBAR_BODY_HIDDEN_CLS},
    ${MC} [data-side-panel-body="true"],
    ${MC} [data-side-panel-body] {
      display: none !important;
    }
    ${MC} [data-testid="aux-pane-split"] > :nth-child(3) {
      height: 40px !important;
      bottom: auto !important;
      z-index: 20 !important;
      overflow: visible !important;
      border-left-color: transparent !important;
      background: transparent !important;
      pointer-events: none !important;
    }
    ${MC} [data-testid="aux-pane-split"] > :nth-child(3) > *,
    ${MC} [data-testid="aux-pane-split"] > :nth-child(3) .browser-hole-ancestor,
    ${MC} [data-testid="aux-pane-split"] > :nth-child(3) [data-aux-pane-open],
    ${MC} [data-testid="aux-pane-split"] > :nth-child(3) [data-side-panel-focus-scope],
    ${MC} [data-testid="aux-pane-split"] > :nth-child(3) [data-split-sized] {
      background: transparent !important;
      pointer-events: none !important;
    }
    ${MC} [data-side-panel-strip] {
      background: transparent !important;
      border-bottom-color: transparent !important;
      pointer-events: none !important;
      padding-right: 148px !important;
    }
    ${MC} [data-side-panel-strip] > :not([data-testid="side-panel-drag-spacer"]) {
      pointer-events: auto !important;
      -webkit-app-region: no-drag !important;
      app-region: no-drag !important;
    }
    ${MC} [data-side-panel-strip] > :not([data-testid="side-panel-drag-spacer"]) :is(.agy-aux-tab, [data-testid="agy-ext-aux-tab"], button, a) {
      -webkit-app-region: no-drag !important;
      app-region: no-drag !important;
    }
    ${MC} [data-side-panel-strip] [data-testid="side-panel-drag-spacer"] {
      pointer-events: auto !important;
      -webkit-app-region: drag !important;
      app-region: drag !important;
    }
    ${MC} [data-testid="aux-pane-split"] > :first-child {
      width: 100% !important;
      max-width: 100% !important;
      flex: 1 1 100% !important;
      pointer-events: auto !important;
      visibility: visible !important;
      clip-path: none !important;
      opacity: 1 !important;
      z-index: 1 !important;
      transition: none !important;
    }
    ${MC} .agy-sheet,
    ${MC} [data-main-content-body] .agy-layout-vars,
    ${MC} [data-main-content-header] .agy-layout-vars {
      --aux-pane-width: 0px !important;
      --settled-content-width: calc(100vw - var(--sidebar-width, 0px)) !important;
    }
    ${MC} [data-main-content-header="true"] > div,
    ${MC} [data-main-content-header] > div {
      -webkit-app-region: no-drag !important;
      app-region: no-drag !important;
    }
    ${MC} [data-main-content-header="true"] > div > :first-child,
    ${MC} [data-main-content-header] > div > :first-child {
      visibility: hidden !important;
      pointer-events: none !important;
    }
    ${MC} [data-main-content-header="true"] > div > :nth-child(2),
    ${MC} [data-main-content-header] > div > :nth-child(2) {
      padding-right: 76px !important;
      pointer-events: auto !important;
      -webkit-app-region: no-drag !important;
      app-region: no-drag !important;
    }
    ${MC} [data-main-content-body="true"],
    ${MC} [data-main-content-body] {
      border-radius: 12px !important;
    }
    ${MC} .agy-floating-composer-host,
    ${MC} [data-testid="aux-pane-floating-composer-host"],
    ${MC} [data-testid="aux-pane-floating-composer"] {
      display: none !important;
      pointer-events: none !important;
    }
    ${MC} [data-side-panel-strip] .agy-aux-tab:not([${TOPBAR_CONV_SLOT_ATTR}]),
    ${MC} [data-side-panel-strip] [data-testid="agy-ext-aux-tab"] {
      background: transparent !important;
      color: var(--secondary-foreground) !important;
    }
    ${MC} [data-side-panel-strip] .agy-aux-tab:not([${TOPBAR_CONV_SLOT_ATTR}]):hover,
    ${MC} [data-side-panel-strip] [data-testid="agy-ext-aux-tab"]:hover {
      background: color-mix(in srgb, var(--secondary) 75%, transparent) !important;
      color: var(--foreground) !important;
    }

    :is(html[${TOPBAR_INSTANT_ATTR}="true"], html[${TOPBAR_PENDING_CHAT_ATTR}="true"]) [data-testid="aux-pane-split"],
    :is(html[${TOPBAR_INSTANT_ATTR}="true"], html[${TOPBAR_PENDING_CHAT_ATTR}="true"]) [data-testid="aux-pane-split"] > *,
    :is(html[${TOPBAR_INSTANT_ATTR}="true"], html[${TOPBAR_PENDING_CHAT_ATTR}="true"]) [data-side-panel-strip],
    :is(html[${TOPBAR_INSTANT_ATTR}="true"], html[${TOPBAR_PENDING_CHAT_ATTR}="true"]) [data-side-panel-body] {
      transition: none !important;
      animation: none !important;
    }

    html[${TOPBAR_HTML_ATTR}="conversation"] [data-main-content-header="true"] > div > :first-child {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
    }
    html[${TOPBAR_HTML_ATTR}="conversation"] [data-main-content-header="true"] nav[aria-label="Breadcrumb"] {
      display: flex;
      align-items: center;
      flex: 0 1 auto;
      min-width: 0;
    }
    html[${TOPBAR_HTML_ATTR}="conversation"] [data-main-content-header="true"] nav[aria-label="Breadcrumb"] ol > li:not(:last-child) {
      display: none !important;
    }
    html[${TOPBAR_HTML_ATTR}="conversation"] [data-main-content-header="true"] nav[aria-label="Breadcrumb"] ol > li:last-child [data-testid="breadcrumb-segment"] {
      height: 28px;
      background: var(--secondary) !important;
      color: var(--foreground) !important;
      padding-inline: 10px !important;
      border-radius: 9999px !important;
      max-width: 200px;
    }
  `;
}

function createMaterialSvg(doc, size, d, className = '') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = typeof doc.createElementNS === 'function' ? doc.createElementNS(ns, 'svg') : doc.createElement('svg');
  svg.setAttribute?.('xmlns', ns);
  svg.setAttribute?.('width', String(size));
  svg.setAttribute?.('height', String(size));
  svg.setAttribute?.('viewBox', '0 -960 960 960');
  svg.setAttribute?.('fill', 'currentColor');
  svg.setAttribute?.('aria-hidden', 'true');
  if (className) svg.setAttribute?.('class', className);
  const path = typeof doc.createElementNS === 'function' ? doc.createElementNS(ns, 'path') : doc.createElement('path');
  path.setAttribute?.('d', d);
  svg.appendChild?.(path);
  return svg;
}

function cloneTabIcon(doc, iconNode) {
  if (!iconNode) return null;
  const wrap = doc.createElement('div');
  wrap.className = 'relative flex shrink-0 items-center justify-center w-4 h-4';
  wrap.setAttribute?.('aria-hidden', 'true');
  if (typeof iconNode.cloneNode === 'function') {
    const cloned = iconNode.cloneNode(true);
    cloned.removeAttribute?.('id');
    wrap.appendChild(cloned);
  }
  return wrap;
}

export function createTopBarUnifiedTabs(doc, opts = {}) {
  if (!doc?.documentElement || !doc?.head) return null;
  const win = doc.defaultView || (typeof globalThis.window !== 'undefined' ? globalThis.window : null);
  const text = typeof opts.text === 'function' ? opts.text : (zh => zh);
  const controller = new AbortController();
  if (opts.signal) {
    if (opts.signal.aborted) {
      controller.abort();
      return { sync() {}, onConversationNavigate() {}, dispose() {} };
    }
    opts.signal.addEventListener('abort', () => dispose(), { once: true });
  }

  const getConversationRouteId = () => {
    const pathname = String(win?.location?.pathname || '');
    const match = pathname.match(/^\/c\/([^/?#]+)/);
    return match ? match[1] : '';
  };
  const convOpenSettleMs = Number.isFinite(opts.conversationOpenSettleMs) && opts.conversationOpenSettleMs >= 0
    ? opts.conversationOpenSettleMs
    : CONVERSATION_OPEN_SETTLE_MS;

  let disposed = false;
  let styleEl = null;
  let convSlot = null;
  let tabsSlot = null;
  let convSig = '';
  let tabsSig = '';
  let mode = '';
  let mainChatActive = false;
  let lastStripActiveTabId = '';
  let lastStripTabCount = 0;
  let lastExtAuxActive = false;
  let lastConvRouteId = getConversationRouteId();
  let preferMainChatUntil = 0;
  let pendingChatTimer = null;
  let syncing = false;
  let syncRaf = null;
  let instantTimer = null;
  let maximizeTimers = [];
  let observer = null;

  const isEnabled = () => (typeof opts.enabled === 'function' ? Boolean(opts.enabled()) : opts.enabled !== false);
  const isOverviewPinned = () => {
    if (typeof opts.pinOverview === 'function') return Boolean(opts.pinOverview());
    if (typeof opts.pinOverview === 'boolean') return opts.pinOverview;
    return Boolean(doc.documentElement?.hasAttribute?.('data-agy-pin-overview'));
  };
  const isExtAuxTabActive = strip => Boolean(strip?.querySelector?.('[data-testid="agy-ext-aux-tab"][data-active="true"]'));
  const ensureStyle = () => {
    if (styleEl && styleEl.isConnected) return styleEl;
    const existing = doc.querySelector?.(`style[${TOPBAR_STYLE_ATTR}]`);
    if (existing) {
      styleEl = existing;
      return styleEl;
    }
    styleEl = doc.createElement('style');
    styleEl.setAttribute(TOPBAR_STYLE_ATTR, '');
    styleEl.textContent = buildTopBarStylesheet();
    doc.head.appendChild(styleEl);
    return styleEl;
  };
  const clearConversationOpenIntent = () => {
    preferMainChatUntil = 0;
    if (pendingChatTimer !== null) {
      clearTimeout(pendingChatTimer);
      pendingChatTimer = null;
    }
    if (doc.documentElement.hasAttribute?.(TOPBAR_PENDING_CHAT_ATTR)) {
      doc.documentElement.removeAttribute?.(TOPBAR_PENDING_CHAT_ATTR);
    }
  };
  const markConversationOpenIntent = () => {
    preferMainChatUntil = Date.now() + convOpenSettleMs;
    if (!disposed && isEnabled()) {
      ensureStyle();
      if (doc.documentElement.getAttribute?.(TOPBAR_PENDING_CHAT_ATTR) !== 'true') {
        doc.documentElement.setAttribute?.(TOPBAR_PENDING_CHAT_ATTR, 'true');
      }
      if (pendingChatTimer !== null) clearTimeout(pendingChatTimer);
      pendingChatTimer = setTimeout(() => {
        pendingChatTimer = null;
        if (preferMainChatUntil <= Date.now()) {
          doc.documentElement.removeAttribute?.(TOPBAR_PENDING_CHAT_ATTR);
        }
      }, convOpenSettleMs + 20);
    }
  };
  const hasConversationOpenIntent = () => preferMainChatUntil > Date.now();

  const clearMaximizeTimers = () => {
    for (const id of maximizeTimers) clearTimeout(id);
    maximizeTimers = [];
  };

  const clearInstantTimer = () => {
    if (instantTimer !== null) {
      clearTimeout(instantTimer);
      instantTimer = null;
    }
    doc.documentElement.removeAttribute?.(TOPBAR_INSTANT_ATTR);
  };

  const pulseInstant = (ms = 180) => {
    if (disposed) return;
    if (instantTimer !== null) clearTimeout(instantTimer);
    doc.documentElement.setAttribute?.(TOPBAR_INSTANT_ATTR, 'true');
    instantTimer = setTimeout(() => {
      instantTimer = null;
      doc.documentElement.removeAttribute?.(TOPBAR_INSTANT_ATTR);
    }, ms);
  };

  const syncBodyHiddenClass = hidden => {
    const body = doc.querySelector?.('[data-side-panel-body="true"], [data-side-panel-body]');
    if (!body?.classList) return;
    const has = body.classList.contains(TOPBAR_BODY_HIDDEN_CLS);
    if (hidden && !has) body.classList.add(TOPBAR_BODY_HIDDEN_CLS);
    else if (!hidden && has) body.classList.remove(TOPBAR_BODY_HIDDEN_CLS);
  };

  const syncConvSlotState = () => {
    if (convSlot) {
      const nextCls = mainChatActive ? TOPBAR_AUX_TAB_ACTIVE : TOPBAR_AUX_TAB_INACTIVE;
      if (convSlot.className !== nextCls) convSlot.className = nextCls;
    }
    const convBtn = convSlot?.querySelector?.('[data-testid="agy-topbar-conversation-tab"]');
    if (convBtn) {
      const curAria = convBtn.getAttribute?.('aria-current');
      if (mainChatActive) {
        if (curAria !== 'page') convBtn.setAttribute?.('aria-current', 'page');
      } else if (curAria !== null && curAria !== undefined) {
        convBtn.removeAttribute?.('aria-current');
      }
    }
  };

  const findOverviewContext = () => {
    const ovHost = doc.querySelector?.('[data-testid="overview-panel-host"]');
    if (!ovHost) return null;
    const fiberKey = Object.keys(ovHost).find(k => k.startsWith('__reactFiber$'));
    if (!fiberKey) return null;
    let fiber = ovHost[fiberKey];
    for (let i = 0; i < 8 && fiber; i += 1, fiber = fiber.return) {
      let dep = fiber.dependencies?.firstContext;
      while (dep) {
        const val = dep.memoizedValue;
        if (val && typeof val === 'object' && typeof val.setBreakpoint === 'function' && 'breakpoint' in val && 'cascadeId' in val) {
          return { ovHost, ctx: val };
        }
        dep = dep.next;
      }
    }
    return null;
  };

  const syncOverviewBreakpoint = () => {
    if (disposed || !mainChatActive) return;
    const sheet = doc.querySelector?.('.agy-sheet');
    if (sheet?.getAttribute?.('data-side-panel-maximized') !== 'true') return;
    const found = findOverviewContext();
    if (!found || !found.ctx.cascadeId) return;
    const rect = found.ovHost.getBoundingClientRect?.();
    const width = rect?.width || 0;
    if (width <= 0) return;
    const vw = win?.innerWidth || width;
    const base = Math.max(0.3 * vw, 768);
    let targetBp = width >= base + 672 ? 'large' : (width >= base + 368 ? 'medium' : 'small');
    if (targetBp === 'small' && isOverviewPinned() && found.ctx.presentation !== 'dropdown') {
      targetBp = 'medium';
    }
    if (found.ctx.breakpoint !== targetBp || found.ctx.measuredFor !== found.ctx.cascadeId) {
      try {
        found.ctx.setBreakpoint(targetBp, found.ctx.cascadeId);
      } catch {}
    }
  };

  const setMainChatView = active => {
    const next = Boolean(active);
    const changed = next !== mainChatActive;
    mainChatActive = next;
    if (next) {
      const strip = doc.querySelector?.('[data-side-panel-strip="true"], [data-side-panel-strip]');
      lastStripActiveTabId = strip?.getAttribute?.('data-active-tab-id') || '';
      lastStripTabCount = strip ? readNativeSidePanelTabs(strip).length : 0;
      lastExtAuxActive = isExtAuxTabActive(strip);
      doc.documentElement.setAttribute?.(TOPBAR_VIEW_ATTR, 'main-chat');
    } else {
      lastStripActiveTabId = '';
      lastStripTabCount = 0;
      lastExtAuxActive = false;
      doc.documentElement.removeAttribute?.(TOPBAR_VIEW_ATTR);
    }
    syncBodyHiddenClass(next);
    syncConvSlotState();
    if (changed) pulseInstant(60);
    if (next) {
      if (typeof win?.requestAnimationFrame === 'function') {
        win.requestAnimationFrame(() => syncOverviewBreakpoint());
      } else {
        syncOverviewBreakpoint();
      }
    }
  };

  const removeStyle = () => {
    if (styleEl) {
      styleEl.remove?.();
      styleEl = null;
    }
    const leftovers = doc.querySelectorAll?.(`style[${TOPBAR_STYLE_ATTR}]`) || [];
    for (const node of leftovers) node.remove?.();
  };

  const removeConvSlot = () => {
    convSig = '';
    if (convSlot) {
      convSlot.remove?.();
      convSlot = null;
    }
    const stale = doc.querySelectorAll?.(`[${TOPBAR_CONV_SLOT_ATTR}]`) || [];
    for (const node of stale) node.remove?.();
  };

  const removeTabsSlot = () => {
    tabsSig = '';
    if (tabsSlot) {
      tabsSlot.remove?.();
      tabsSlot = null;
    }
    const stale = doc.querySelectorAll?.(`[${TOPBAR_TABS_SLOT_ATTR}]`) || [];
    for (const node of stale) node.remove?.();
  };

  const setHtmlMode = nextMode => {
    mode = nextMode;
    if (!nextMode) {
      if (doc.documentElement.hasAttribute?.(TOPBAR_HTML_ATTR)) {
        doc.documentElement.removeAttribute?.(TOPBAR_HTML_ATTR);
      }
    } else if (doc.documentElement.getAttribute?.(TOPBAR_HTML_ATTR) !== nextMode) {
      doc.documentElement.setAttribute?.(TOPBAR_HTML_ATTR, nextMode);
    }
  };

  const switchToConversation = () => {
    if (disposed) return;
    clearMaximizeTimers();
    const sheet = doc.querySelector?.('.agy-sheet');
    if (!sheet) return;
    const isMaximized = sheet.getAttribute?.('data-side-panel-maximized') === 'true';
    if (isMaximized) {
      setMainChatView(true);
      return;
    }
    const isDocked = sheet.getAttribute?.('data-side-panel-docked') === 'true';
    if (isDocked) {
      doc.querySelector?.('[data-testid="toggle-aux-sidebar"]')?.click?.();
    }
  };

  const openSidePanelMaximized = afterOpen => {
    if (disposed) return;
    clearMaximizeTimers();
    clearConversationOpenIntent();
    setMainChatView(false);
    pulseInstant(180);
    if (typeof afterOpen === 'function') afterOpen();
    const sheet = doc.querySelector?.('.agy-sheet');
    if (!sheet) return;
    if (sheet.getAttribute?.('data-side-panel-maximized') === 'true') return;
    const isDocked = sheet.getAttribute?.('data-side-panel-docked') === 'true';
    if (!isDocked) {
      doc.querySelector?.('[data-testid="toggle-aux-sidebar"]')?.click?.();
    }
    let clickedMaximize = false;
    const tryMaximize = () => {
      if (disposed || clickedMaximize) return;
      const curSheet = doc.querySelector?.('.agy-sheet');
      if (!curSheet || curSheet.getAttribute?.('data-side-panel-maximized') === 'true') {
        clearMaximizeTimers();
        return;
      }
      const maxBtn = doc.querySelector?.('[data-testid="toggle-maximize-pane"]');
      if (maxBtn) {
        clickedMaximize = true;
        maxBtn.click?.();
        clearMaximizeTimers();
      }
    };
    for (const delayMs of [0, 50, 140, 280]) {
      maximizeTimers.push(setTimeout(tryMaximize, delayMs));
    }
  };

  const selectSidePanelTabMaximized = tabId => {
    const strip = doc.querySelector?.('[data-side-panel-strip="true"], [data-side-panel-strip]');
    const targetBtn = [...(strip?.querySelectorAll?.('button[data-tab-id]') || [])]
      .find(b => b.getAttribute?.('data-tab-id') === tabId);
    openSidePanelMaximized(() => {
      targetBtn?.click?.();
    });
  };

  const closeSidePanelTab = tabId => {
    const strip = doc.querySelector?.('[data-side-panel-strip="true"], [data-side-panel-strip]');
    const targetBtn = [...(strip?.querySelectorAll?.('button[data-tab-id]') || [])]
      .find(b => b.getAttribute?.('data-tab-id') === tabId);
    const closeBtn = targetBtn?.closest?.('.agy-aux-tab')?.querySelector?.('button:not([data-tab-id])');
    closeBtn?.click?.();
    scheduleSync();
  };

  const openNewSidePanelTabMaximized = () => {
    openSidePanelMaximized(() => {
      doc.querySelector?.('[data-side-panel-strip] [data-testid="side-panel-new-tab-button"]')?.click?.();
    });
  };

  const renderConvSlot = (strip, title, project) => {
    const tooltip = project ? `${project} / ${title}` : title;
    const nextSig = `${title}\0${tooltip}`;
    if (!convSlot || !convSlot.isConnected || convSlot.parentElement !== strip) {
      removeConvSlot();
      convSlot = doc.createElement('div');
      convSlot.setAttribute(TOPBAR_CONV_SLOT_ATTR, 'true');
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = TOPBAR_AUX_BTN_CLS;
      btn.setAttribute?.('data-testid', 'agy-topbar-conversation-tab');
      btn.addEventListener('click', switchToConversation);
      const iconWrap = doc.createElement('div');
      iconWrap.className = 'relative flex shrink-0 items-center justify-center w-4 h-4';
      iconWrap.setAttribute?.('aria-hidden', 'true');
      iconWrap.appendChild(createMaterialSvg(doc, 16, TOPBAR_ICON_CHAT));
      const label = doc.createElement('div');
      label.className = TOPBAR_AUX_TITLE_CLS;
      btn.appendChild(iconWrap);
      btn.appendChild(label);
      convSlot.appendChild(btn);
      strip.insertBefore(convSlot, strip.firstElementChild || null);
      convSig = '';
    }
    syncConvSlotState();
    if (nextSig !== convSig) {
      convSig = nextSig;
      const btn = convSlot.querySelector('[data-testid="agy-topbar-conversation-tab"]');
      const label = convSlot.querySelector('.agy-aux-tab-title');
      if (btn) {
        btn.title = tooltip;
        btn.setAttribute?.('aria-label', `${text('切换到对话', 'Switch to conversation')}: ${title}`);
      }
      if (label) {
        label.textContent = title;
        label.title = title;
      }
    }
  };

  const renderTabsSlot = (container, tabs, hasNewTab) => {
    const nextSig = `${tabs.map(t => `${t.id}|${t.title}|${t.iconSig}|${t.closable ? 1 : 0}`).join(';;')}#${hasNewTab ? 1 : 0}`;
    if (!tabsSlot || !tabsSlot.isConnected || tabsSlot.parentElement !== container) {
      removeTabsSlot();
      tabsSlot = doc.createElement('div');
      tabsSlot.setAttribute(TOPBAR_TABS_SLOT_ATTR, 'true');
      tabsSlot.setAttribute?.('data-testid', 'agy-topbar-side-tabs');
      container.appendChild(tabsSlot);
      tabsSig = '';
    }
    if (nextSig === tabsSig) return;
    tabsSig = nextSig;
    while (tabsSlot.firstChild) tabsSlot.firstChild.remove();

    const list = doc.createElement('div');
    list.className = 'flex items-center overflow-x-auto select-none scrollbar-none min-w-0 gap-px py-1';
    if (list.style) {
      list.style.scrollbarWidth = 'none';
      list.style.overscrollBehaviorY = 'none';
    }
    for (const tab of tabs) {
      const item = doc.createElement('div');
      item.className = TOPBAR_AUX_TAB_INACTIVE;

      const selectBtn = doc.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = TOPBAR_AUX_BTN_CLS;
      selectBtn.title = tab.title;
      selectBtn.setAttribute?.('data-agy-mirror-tab-id', tab.id);
      selectBtn.addEventListener('click', () => selectSidePanelTabMaximized(tab.id));

      const iconEl = cloneTabIcon(doc, tab.iconNode);
      if (iconEl) selectBtn.appendChild(iconEl);

      const titleEl = doc.createElement('div');
      titleEl.className = TOPBAR_AUX_TITLE_CLS;
      titleEl.title = tab.title;
      titleEl.textContent = tab.title;
      selectBtn.appendChild(titleEl);
      item.appendChild(selectBtn);

      if (tab.closable) {
        const hoverWrap = doc.createElement('div');
        hoverWrap.className = TOPBAR_HOVER_WRAP_CLS;
        if (hoverWrap.style) {
          hoverWrap.style.background = 'linear-gradient(to right, transparent 0%, var(--secondary) 25%)';
        }
        const closeBtn = doc.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = TOPBAR_HOVER_CLOSE_CLS;
        closeBtn.setAttribute?.('aria-label', `${text('关闭标签页', 'Close tab')}: ${tab.title}`);
        closeBtn.appendChild(createMaterialSvg(doc, 13, TOPBAR_ICON_CLOSE));
        closeBtn.addEventListener('click', event => {
          event.stopPropagation?.();
          closeSidePanelTab(tab.id);
        });
        hoverWrap.appendChild(closeBtn);
        item.appendChild(hoverWrap);
      }

      list.appendChild(item);
    }
    tabsSlot.appendChild(list);

    if (hasNewTab) {
      const addBtn = doc.createElement('button');
      addBtn.type = 'button';
      addBtn.className = TOPBAR_NEW_TAB_BTN_CLS;
      addBtn.title = text('新建标签页', 'New Tab');
      addBtn.setAttribute?.('aria-label', text('新建标签页', 'New Tab'));
      addBtn.setAttribute?.('data-testid', 'agy-topbar-new-tab');
      addBtn.appendChild(createMaterialSvg(doc, 18, TOPBAR_ICON_PLUS, 'pointer-events-none outline-none'));
      addBtn.addEventListener('click', openNewSidePanelTabMaximized);
      tabsSlot.appendChild(addBtn);
    }
  };

  const sync = () => {
    if (disposed || syncing) return;
    syncing = true;
    try {
      if (!isEnabled()) {
        clearMaximizeTimers();
        clearInstantTimer();
        clearConversationOpenIntent();
        setMainChatView(false);
        setHtmlMode('');
        removeConvSlot();
        removeTabsSlot();
        removeStyle();
        return;
      }

      const curConvRouteId = getConversationRouteId();
      if (curConvRouteId !== lastConvRouteId) {
        const prevConvRouteId = lastConvRouteId;
        lastConvRouteId = curConvRouteId;
        if (curConvRouteId) {
          markConversationOpenIntent();
        } else if (prevConvRouteId) {
          clearConversationOpenIntent();
        }
      }

      const sheet = doc.querySelector?.('.agy-sheet');
      const strip = doc.querySelector?.('[data-side-panel-strip="true"], [data-side-panel-strip]');
      const mainHdr = doc.querySelector?.('[data-main-content-header="true"], [data-main-content-header]');
      const { title: convTitle, project: convProject } = extractConversationTitle(doc);

      if (!sheet || !convTitle) {
        if (hasConversationOpenIntent() && sheet?.getAttribute?.('data-side-panel-maximized') === 'true') {
          ensureStyle();
          setHtmlMode('maximized');
          if (!mainChatActive) setMainChatView(true);
          syncBodyHiddenClass(true);
          return;
        }
        setMainChatView(false);
        setHtmlMode('');
        removeConvSlot();
        removeTabsSlot();
        return;
      }

      const isMaximized = sheet.getAttribute?.('data-side-panel-maximized') === 'true';
      const isDocked = sheet.getAttribute?.('data-side-panel-docked') === 'true';
      const tabs = strip ? readNativeSidePanelTabs(strip) : [];

      if (isMaximized && strip) {
        const settlingConvOpen = hasConversationOpenIntent();
        if (settlingConvOpen) {
          if (!mainChatActive) {
            setMainChatView(true);
          } else {
            lastStripActiveTabId = strip.getAttribute?.('data-active-tab-id') || '';
            lastStripTabCount = tabs.length;
            lastExtAuxActive = isExtAuxTabActive(strip);
          }
        } else if (mainChatActive) {
          const curActiveTabId = strip.getAttribute?.('data-active-tab-id') || '';
          const curTabCount = tabs.length;
          const curExtAuxActive = isExtAuxTabActive(strip);
          if (
            (!lastExtAuxActive && curExtAuxActive) ||
            (curActiveTabId && lastStripActiveTabId && curActiveTabId !== lastStripActiveTabId && curTabCount >= lastStripTabCount)
          ) {
            setMainChatView(false);
          } else {
            lastStripActiveTabId = curActiveTabId;
            lastStripTabCount = curTabCount;
            lastExtAuxActive = curExtAuxActive;
          }
        }
        ensureStyle();
        setHtmlMode('maximized');
        removeTabsSlot();
        renderConvSlot(strip, convTitle, convProject);
        syncBodyHiddenClass(mainChatActive);
        if (mainChatActive) syncOverviewBreakpoint();
        return;
      }

      setMainChatView(false);

      if (!isMaximized && !isDocked && mainHdr && tabs.length > 0) {
        const container = mainHdr.firstElementChild?.firstElementChild || null;
        if (container) {
          ensureStyle();
          setHtmlMode('conversation');
          removeConvSlot();
          const hasNewTab = Boolean(strip?.querySelector?.('[data-testid="side-panel-new-tab-button"]'));
          renderTabsSlot(container, tabs, hasNewTab);
          return;
        }
      }

      setHtmlMode('');
      removeConvSlot();
      removeTabsSlot();
    } finally {
      syncing = false;
    }
  };

  const handleDocClick = event => {
    if (disposed || !isEnabled()) return;
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return;

    const auxTabTrigger = target.closest(
      '[data-side-panel-strip] .agy-aux-tab button[data-tab-id], [data-side-panel-strip] [data-testid="side-panel-new-tab-button"], [data-side-panel-strip] [data-testid="agy-ext-aux-tab"]'
    );
    if (auxTabTrigger && !target.closest('[data-testid="agy-ext-aux-tab-close"]')) {
      clearConversationOpenIntent();
      if (mainChatActive) setMainChatView(false);
      return;
    }

    if (target.closest('[data-testid="toggle-maximize-pane"]')) {
      clearConversationOpenIntent();
    }

    if (mainChatActive) {
      const auxLauncher = target.closest(
        '[data-testid^="overview-panel-row-"], [data-testid^="accumulated-item-"], [data-testid="changed-files-card-review"]'
      );
      if (auxLauncher) {
        clearConversationOpenIntent();
        setMainChatView(false);
        return;
      }
    }

    const convLink = target.closest(
      '[data-testid="conversation-row-sidebar"] a, [data-testid="conversation-row-sidebar"], [data-testid="agy-sidebar-running-item"], a[href^="/c/"]'
    );
    if (convLink && !target.closest('button')) {
      clearMaximizeTimers();
      markConversationOpenIntent();
      const sheet = doc.querySelector?.('.agy-sheet');
      if (sheet?.getAttribute?.('data-side-panel-maximized') === 'true' && !mainChatActive) {
        setMainChatView(true);
      }
    }
  };

  const handleDocKeyDown = event => {
    if (disposed || !isEnabled() || !mainChatActive) return;
    if (event?.key !== 'Enter' && event?.key !== ' ') return;
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('[data-testid="agy-ext-aux-tab-close"]')) return;
    if (target.closest('[data-side-panel-strip] [data-testid="agy-ext-aux-tab"]')) {
      clearConversationOpenIntent();
      setMainChatView(false);
    }
  };

  doc.addEventListener?.('click', handleDocClick, { capture: true, signal: controller.signal });
  doc.addEventListener?.('keydown', handleDocKeyDown, { capture: true, signal: controller.signal });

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

  win?.addEventListener?.('resize', scheduleSync, { signal: controller.signal });
  win?.addEventListener?.('popstate', scheduleSync, { signal: controller.signal });

  const onConversationNavigate = targetId => {
    if (disposed || !isEnabled()) return;
    const nextId = String(targetId || '').trim();
    if (!nextId) return;
    clearMaximizeTimers();
    markConversationOpenIntent();
    const sheet = doc.querySelector?.('.agy-sheet');
    if (sheet?.getAttribute?.('data-side-panel-maximized') === 'true' && !mainChatActive) {
      setMainChatView(true);
    }
    scheduleSync();
  };

  if (typeof globalThis.MutationObserver === 'function' && doc.body) {
    observer = new globalThis.MutationObserver(mutations => {
      let shouldSync = false;
      let urgent = false;
      for (const m of mutations) {
        const t = m.target;
        if (t?.closest?.(`[${TOPBAR_CONV_SLOT_ATTR}], [${TOPBAR_TABS_SLOT_ATTR}]`)) continue;
        shouldSync = true;
        if (
          m.attributeName === 'data-side-panel-maximized' ||
          (hasConversationOpenIntent() && (m.type === 'childList' || m.attributeName === 'data-active-tab-id'))
        ) {
          urgent = true;
          break;
        }
      }
      if (!shouldSync) return;
      if (urgent) {
        if (syncRaf !== null) {
          if (typeof win?.cancelAnimationFrame === 'function') win.cancelAnimationFrame(syncRaf);
          else clearTimeout(syncRaf);
          syncRaf = null;
        }
        sync();
      } else {
        scheduleSync();
      }
    });
    observer.observe(doc.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-side-panel-maximized', 'data-side-panel-docked', 'data-active-tab-id', 'data-active', 'title', 'aria-label', 'class']
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearMaximizeTimers();
    clearInstantTimer();
    clearConversationOpenIntent();
    if (syncRaf !== null) {
      if (typeof win?.cancelAnimationFrame === 'function') win.cancelAnimationFrame(syncRaf);
      else clearTimeout(syncRaf);
      syncRaf = null;
    }
    observer?.disconnect?.();
    observer = null;
    controller.abort();
    setMainChatView(false);
    setHtmlMode('');
    removeConvSlot();
    removeTabsSlot();
    removeStyle();
  }

  sync();
  return {
    sync,
    onConversationNavigate,
    dispose,
    get mode() { return mode; }
  };
}
