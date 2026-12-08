// Antigravity MCP Apps (SEP-1865) backend-agnostic CardSpec renderer (`ui://external-worker/card.html`).
// Built on the shared `lib/mcp-app-kit.mjs` foundation (`createMcpAppHtml`, `window.__ptMcpKit`).
// Zero backend-specific logic: all data projection lives in `lib/mcp-app-spec.mjs` (`schemaVersion: 1`).

import { createMcpAppHtml } from './mcp-app-kit.mjs';

export const MCP_APP_CARD_URI = 'ui://external-worker/card.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

const CARD_SCRIPT = `
(() => {
  const kit = window.__ptMcpKit;
  const { el, makeIcon, fmtDur, fmtCompactNum, fmtCtx, normalizeLocale } = kit;

  const state = {
    sessionId: '',
    specLocale: '',
    lastSpec: null,
    pollTimer: null,
    tickTimer: null,
    startedAtMs: 0,
    prevTotalTokens: 0,
    tokenDelta: 0,
    tokenDeltaUntil: 0,
    aborting: false,
    resuming: false,
    snapshotInFlight: false,
    childrenExpanded: false,
    focusNotice: '',
    focusNoticeTimer: null,
    expandedBackends: new Set()
  };

  const CARD_I18N = {
    'zh-CN': {
      status: { running: '运行中', starting: '启动中', completed: '已完成', needs_input: '等待回复', failed: '失败', timeout: '超时', aborted: '已中止', stale: '已失联', ready: '就绪' },
      subagent: '子智能体',
      child: '子代理',
      childJumpTip: '点击跳转到子代理会话',
      openDrawerTip: '在右侧抽屉打开此子代理会话',
      drawerDisconnected: '未连接抽屉窗口',
      needsInputTitle: '子代理需要你的确认',
      stop: '中止',
      stopping: '中止中…',
      resume: '恢复',
      resuming: '恢复中…',
      batchTitle: '并行子代理批次',
      waitingCount: n => '等待中 ' + n,
      catalogFallback: '子智能体状态',
      readyLabel: '已就绪',
      ctxPrefix: '上下文 ',
      effortPrefix: '思考: ',
      tierPrefix: '通道: ',
      defaultEffortPrefix: '默认思考: ',
      resumeLoading: '继续子代理会话',
      startLoading: '启动子代理',
      noStatus: '暂无状态'
    },
    'zh-TW': {
      status: { running: '執行中', starting: '啟動中', completed: '已完成', needs_input: '等待回覆', failed: '失敗', timeout: '逾時', aborted: '已中止', stale: '已失聯', ready: '就緒' },
      subagent: '子智能體',
      child: '子代理',
      childJumpTip: '點擊跳轉至子代理會話',
      openDrawerTip: '在右側抽屜開啟此子代理會話',
      drawerDisconnected: '未連線抽屜視窗',
      needsInputTitle: '子代理需要你的確認',
      stop: '中止',
      stopping: '中止中…',
      resume: '恢復',
      resuming: '恢復中…',
      batchTitle: '並行子代理批次',
      waitingCount: n => '等待中 ' + n,
      catalogFallback: '子智能體狀態',
      readyLabel: '已就緒',
      ctxPrefix: '上下文 ',
      effortPrefix: '思考: ',
      tierPrefix: '通道: ',
      defaultEffortPrefix: '預設思考: ',
      resumeLoading: '繼續子代理會話',
      startLoading: '啟動子代理',
      noStatus: '暫無狀態'
    },
    en: {
      status: { running: 'Running', starting: 'Starting', completed: 'Completed', needs_input: 'Needs input', failed: 'Failed', timeout: 'Timed out', aborted: 'Aborted', stale: 'Stale', ready: 'Ready' },
      subagent: 'Subagent',
      child: 'Subagent',
      childJumpTip: 'Open subagent session in drawer',
      openDrawerTip: 'Open this subagent session in drawer',
      drawerDisconnected: 'Drawer window not connected',
      needsInputTitle: 'Subagent requires your input',
      stop: 'Stop',
      stopping: 'Stopping…',
      resume: 'Resume',
      resuming: 'Resuming…',
      batchTitle: 'Parallel subagent batch',
      waitingCount: n => 'Waiting ' + n,
      catalogFallback: 'Subagent status',
      readyLabel: 'Ready',
      ctxPrefix: 'Context ',
      effortPrefix: 'Effort: ',
      tierPrefix: 'Tier: ',
      defaultEffortPrefix: 'Default effort: ',
      resumeLoading: 'Resuming subagent session',
      startLoading: 'Starting subagent',
      noStatus: 'No status available'
    }
  };

  let bridge = null;
  function activeLocale() {
    return state.specLocale || (bridge ? bridge.getHostLocale() : '') || 'zh-CN';
  }
  function L() {
    return CARD_I18N[activeLocale()] || CARD_I18N.en;
  }
  function statusLabel(st) {
    const map = L().status;
    return map[st] || st || map.ready;
  }
  function makeBadge(status, labelOverride) {
    const b = el('span', 'badge ' + (status || ''));
    const dot = el('span', 'dot' + (status === 'running' || status === 'starting' ? ' pulse' : ''));
    b.append(dot, el('span', '', labelOverride || statusLabel(status)));
    return b;
  }

  function upgradeLegacyBatchSpec(spec, rawText) {
    if (!spec || spec.view !== 'batch') return spec;
    let raw = null;
    if (typeof rawText === 'string' && rawText.trim()) {
      try { raw = JSON.parse(rawText); } catch {}
    }
    const members = Array.isArray(spec.members) && spec.members.length
      ? spec.members
      : [
          ...(Array.isArray(raw?.results) ? raw.results.map(m => ({ ...m, stillRunning: false })) : []),
          ...(Array.isArray(raw?.pending) ? raw.pending.map(m => ({ ...m, stillRunning: true })) : [])
        ];
    const pendingList = members.filter(m => m && (m.stillRunning || m.status === 'running' || m.status === 'starting'));
    const doneList = members.filter(m => m && !m.stillRunning && m.status !== 'running' && m.status !== 'starting');
    const completedCount = Number.isFinite(Number(raw?.completedCount)) ? Number(raw.completedCount) : (doneList.length || Number(spec.completedCount) || 0);
    const pendingCount = Number.isFinite(Number(raw?.pendingCount)) ? Number(raw.pendingCount) : (pendingList.length || Number(spec.pendingCount) || 0);
    const totalCount = Math.max(members.length, completedCount + pendingCount);
    const lang = spec.locale || activeLocale();
    const sep = lang === 'en' ? ', ' : '、';
    const pool = pendingCount > 0 ? (pendingList.length ? pendingList : members) : members;
    const names = pool.map(m => String(m?.role || m?.sessionId || '')).filter(Boolean);
    const shown = names.slice(0, 3).join(sep) + (names.length > 3 ? (lang === 'en' ? ' +' + (names.length - 3) + ' more' : (lang === 'zh-TW' ? ' 等 ' + names.length + ' 個' : ' 等 ' + names.length + ' 个')) : '');
    const progress = totalCount > 0 ? (lang === 'en' ? ' (' + completedCount + '/' + totalCount + ')' : '（' + completedCount + '/' + totalCount + '）') : '';
    const label = pendingCount > 0
      ? (shown ? (lang === 'en' ? 'Waiting for ' + shown + progress : '正在等待 ' + shown + progress) : (lang === 'en' ? 'Waiting for ' + pendingCount + (pendingCount === 1 ? ' subagent' : ' subagents') : (lang === 'zh-TW' ? '正在等待 ' + pendingCount + ' 個子代理' : '正在等待 ' + pendingCount + ' 个子代理')))
      : '';
    return {
      schemaVersion: 1,
      locale: lang,
      ...(spec.ui ? { ui: spec.ui } : {}),
      view: 'receipt',
      sessionId: String(pool[0]?.sessionId || ''),
      title: names[0] || spec.batchId || L().subagent,
      titles: names.length ? names : [spec.batchId || L().subagent],
      ...(label ? { label } : {}),
      status: pendingCount > 0 ? 'running' : 'completed',
      icon: pendingCount > 0 ? 'clock' : 'check',
      iconTone: pendingCount > 0 ? 'accent' : 'ok',
      durationMs: 0
    };
  }

  function extractSpec(msgParams) {
    if (!msgParams || typeof msgParams !== 'object') return null;
    const rawTxt = msgParams.content && msgParams.content[0] && msgParams.content[0].text;
    if (msgParams.structuredContent && typeof msgParams.structuredContent === 'object') {
      if (msgParams.structuredContent._cardSpec && typeof msgParams.structuredContent._cardSpec === 'object') {
        return upgradeLegacyBatchSpec(msgParams.structuredContent._cardSpec, rawTxt);
      }
      if (msgParams.structuredContent.schemaVersion === 1 && msgParams.structuredContent.view) {
        return upgradeLegacyBatchSpec(msgParams.structuredContent, rawTxt);
      }
    }
    if (typeof rawTxt === 'string' && rawTxt.trim()) {
      try {
        const parsed = JSON.parse(rawTxt);
        if (parsed && parsed._cardSpec) return upgradeLegacyBatchSpec(parsed._cardSpec, rawTxt);
        if (parsed && parsed.schemaVersion === 1 && parsed.view) return upgradeLegacyBatchSpec(parsed, rawTxt);
        return fallbackSpecFromRaw(parsed);
      } catch {}
    }
    return null;
  }

  function fallbackSpecFromRaw(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const status = String(raw.status || (raw.ok === false ? 'failed' : (raw.stillRunning ? 'running' : 'completed')));
    return {
      schemaVersion: 1,
      view: 'worker',
      sessionId: String(raw.sessionId || ''),
      canFocus: Boolean(raw.sessionId && !raw.ephemeral),
      header: {
        title: String(raw.role || raw.sessionId || L().subagent),
        codeTag: String(raw.model || raw.target || ''),
        pills: [],
        status,
        durationMs: Number(raw.durationMs) || 0,
        startedAt: Number(raw.startedAt) || 0,
        canAbort: Boolean(raw.sessionId && (status === 'running' || status === 'starting' || status === 'needs_input'))
      },
      metrics: [],
      activeTool: null,
      children: [],
      pendingInput: raw.pendingInput || null,
      uiBlocks: [],
      alert: raw.error ? { level: 'error', message: String(raw.error) } : null
    };
  }

  // ---- APP_ACTIONS ----
  const APP_ACTIONS = {
    async snapshot(sessionId) {
      if (!sessionId || !bridge || state.snapshotInFlight) return;
      state.snapshotInFlight = true;
      try {
        const res = await bridge.rpc('tools/call', { name: 'ui_get_worker_snapshot', arguments: { sessionId } });
        const spec = extractSpec(res);
        if (spec) render(spec);
      } catch {} finally {
        state.snapshotInFlight = false;
      }
    },
    async abort(sessionId) {
      if (!sessionId || !bridge || state.aborting) return;
      state.aborting = true;
      if (state.lastSpec) render(state.lastSpec);
      try {
        await bridge.rpc('tools/call', { name: 'ui_abort_worker', arguments: { sessionId } });
        await APP_ACTIONS.snapshot(sessionId);
      } catch {} finally {
        state.aborting = false;
      }
    },
    async resume(sessionId) {
      if (!sessionId || !bridge || state.resuming) return;
      state.resuming = true;
      if (state.lastSpec) render(state.lastSpec);
      try {
        const res = await bridge.rpc('tools/call', { name: 'ui_resume_worker', arguments: { sessionId } });
        const spec = extractSpec(res);
        if (spec) render(spec);
        else await APP_ACTIONS.snapshot(sessionId);
      } catch {} finally {
        state.resuming = false;
      }
    },
    async focus(sessionId, childThreadId) {
      if (!sessionId || !bridge) return;
      try {
        const args = childThreadId ? { sessionId, childThreadId } : { sessionId };
        const res = await bridge.rpc('tools/call', { name: 'ui_focus_worker', arguments: args });
        const txt = res && res.content && res.content[0] && res.content[0].text;
        const parsed = txt ? JSON.parse(txt) : null;
        if (parsed && parsed.ok === false) showTransientNotice(parsed.error || L().drawerDisconnected);
      } catch {
        showTransientNotice(L().drawerDisconnected);
      }
    },
    async message(text) {
      if (!text || !bridge || !bridge.getHostCapabilities().message) return false;
      try {
        await bridge.rpc('ui/message', { role: 'user', content: [{ type: 'text', text }] });
        return true;
      } catch { return false; }
    }
  };

  function showTransientNotice(msg) {
    state.focusNotice = String(msg || '');
    if (state.focusNoticeTimer) clearTimeout(state.focusNoticeTimer);
    state.focusNoticeTimer = setTimeout(() => {
      state.focusNotice = '';
      if (state.lastSpec) render(state.lastSpec);
    }, 1800);
    if (state.lastSpec) render(state.lastSpec);
  }

  function syncTimers(isActive, pollOnly) {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
    if ((isActive || pollOnly) && state.sessionId) {
      state.pollTimer = setInterval(() => { void APP_ACTIONS.snapshot(state.sessionId); }, 2500);
    }
    if (isActive && state.sessionId) {
      state.tickTimer = setInterval(() => {
        const node = document.getElementById('pt-live-elapsed');
        if (node && state.startedAtMs > 0) {
          node.textContent = fmtDur(Math.max(0, Date.now() - state.startedAtMs));
        }
      }, 1000);
    }
  }

  // ---- WORKER_SLOTS ----
  function renderMetricsSlot(spec, ctx) {
    const metrics = Array.isArray(spec.metrics) ? spec.metrics : [];
    if (!metrics.length) return null;
    const bar = el('div', 'metric-grid');
    for (const m of metrics) {
      if (!m || typeof m !== 'object') continue;
      const item = el('span', 'metric-item');
      if (m.tip) item.title = m.tip;
      const ico = m.icon ? makeIcon(m.icon) : null;
      if (ico) item.append(ico);
      item.append(el('span', 'metric-val', m.value ?? ''));
      if (m.unit) item.append(el('span', 'metric-sub', m.unit));
      if (Number(m.added) > 0) item.append(el('span', 'diff-add', '+' + m.added));
      if (Number(m.removed) > 0) item.append(el('span', 'diff-del', '-' + m.removed));
      if (m.icon === 'tokens' && ctx.isRunning && state.tokenDelta > 0 && Date.now() < state.tokenDeltaUntil) {
        item.append(el('span', 'kv-delta', '+' + fmtCompactNum(state.tokenDelta)));
      }
      bar.append(item);
    }
    return bar.childNodes.length ? bar : null;
  }

  function renderActiveToolSlot(spec, ctx) {
    if (!ctx.isRunning || !spec.activeTool || !spec.activeTool.name) return null;
    const sec = el('div', 'section');
    const row = el('div', 'tool-row');
    const ico = makeIcon('tool');
    if (ico) row.append(ico);
    row.append(el('span', 'tool-tag', spec.activeTool.name));
    if (spec.activeTool.target) row.append(el('span', 'tool-target', spec.activeTool.target));
    sec.append(row);
    return sec;
  }

  function makeChildChip(ch) {
    const btn = el('button', 'chip-btn');
    btn.type = 'button';
    btn.title = L().childJumpTip;
    const isChildActive = ch.status === 'running' || ch.status === 'starting';
    const dot = el('span', 'dot' + (isChildActive ? ' pulse' : ''));
    dot.style.color = isChildActive ? 'var(--accent)' : (ch.status === 'failed' || ch.status === 'aborted' ? 'var(--err)' : 'var(--ok)');
    btn.append(dot, el('span', '', ch.label || L().child));
    if (ch.currentTool) btn.append(el('span', 'chip-sub', ch.currentTool));
    else if (!isChildActive) btn.append(el('span', 'chip-sub', statusLabel(ch.status)));
    btn.append(el('span', 'chip-arrow', '›'));
    btn.onclick = () => { void APP_ACTIONS.focus(state.sessionId, ch.id || ''); };
    return btn;
  }

  function renderChildrenSlot(spec) {
    const all = Array.isArray(spec.children) ? spec.children : [];
    if (!all.length) return null;
    const hasRunning = all.some(c => c.status === 'running' || c.status === 'starting');

    if (hasRunning) {
      const sec = el('div', 'section');
      const wrap = el('div', 'children-wrap');
      const ico = makeIcon('branch');
      if (ico) wrap.append(ico);
      wrap.append(el('span', 'child-label', L().child));
      for (const ch of all) wrap.append(makeChildChip(ch));
      if (state.focusNotice) wrap.append(el('span', 'chip-note', state.focusNotice));
      sec.append(wrap);
      return sec;
    }

    const frag = document.createDocumentFragment();
    const toggle = el('button', 'children-head');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', state.childrenExpanded ? 'true' : 'false');
    const left = el('span', 'metric-item');
    const ico = makeIcon('branch');
    if (ico) left.append(ico);
    left.append(el('span', '', L().child + ' (' + all.length + ')'));
    const chev = el('span', 'chev' + (state.childrenExpanded ? ' open' : ''), '›');
    chev.setAttribute('aria-hidden', 'true');
    toggle.append(left, chev);
    toggle.onclick = () => {
      state.childrenExpanded = !state.childrenExpanded;
      render(spec);
    };
    frag.append(toggle);
    if (state.childrenExpanded) {
      const sec = el('div', 'section');
      const wrap = el('div', 'children-wrap');
      for (const ch of all) wrap.append(makeChildChip(ch));
      if (state.focusNotice) wrap.append(el('span', 'chip-note', state.focusNotice));
      sec.append(wrap);
      frag.append(sec);
    }
    return frag;
  }

  function renderPendingInputSlot(spec) {
    const p = spec.pendingInput;
    if (!p || !p.prompt) return null;
    const box = el('div', 'callout warn');
    box.append(el('div', 'callout-title', L().needsInputTitle), el('div', 'callout-body', p.prompt));
    if (Array.isArray(p.options) && p.options.length && bridge && bridge.getHostCapabilities().message) {
      const optRow = el('div', 'opt-row');
      for (const label of p.options.slice(0, 6)) {
        if (!label) continue;
        const b = el('button', 'btn', label);
        b.type = 'button';
        b.onclick = async () => {
          b.disabled = true;
          const ok = await APP_ACTIONS.message(label);
          if (!ok) b.disabled = false;
        };
        optRow.append(b);
      }
      if (optRow.childNodes.length) box.append(optRow);
    }
    return box;
  }

  function renderUiBlocksSlot(spec) {
    const blocks = Array.isArray(spec.uiBlocks) ? spec.uiBlocks : [];
    if (!blocks.length) return null;
    const frag = document.createDocumentFragment();
    for (const blk of blocks.slice(0, 3)) {
      if (!blk || typeof blk !== 'object') continue;
      if (blk.type === 'kv' && Array.isArray(blk.items) && blk.items.length) {
        const kv = el('div', 'kv-bar');
        for (const it of blk.items.slice(0, 6)) {
          const item = el('span', 'kv-item');
          const ico = it.icon ? makeIcon(it.icon) : null;
          if (ico) item.append(ico);
          item.append(el('span', '', it.label), el('span', 'kv-val', it.value ?? ''));
          kv.append(item);
        }
        if (kv.childNodes.length) frag.append(kv);
      } else if (blk.type === 'chips' && Array.isArray(blk.items) && blk.items.length) {
        const sec = el('div', 'section');
        const wrap = el('div', 'children-wrap');
        if (blk.label) wrap.append(el('span', 'child-label', blk.label));
        for (const it of blk.items.slice(0, 6)) {
          const b = el('button', 'chip-btn', it.label);
          b.type = 'button';
          if (it.action && it.action.type === 'focus') {
            b.onclick = () => { void APP_ACTIONS.focus(it.action.sessionId || state.sessionId, it.action.childThreadId || ''); };
          } else {
            b.disabled = true;
          }
          wrap.append(b);
        }
        sec.append(wrap);
        frag.append(sec);
      } else if (blk.type === 'note' && blk.text) {
        const box = el('div', 'callout note');
        box.append(el('div', 'callout-body', blk.text));
        frag.append(box);
      }
    }
    return frag.childNodes.length ? frag : null;
  }

  function renderAlertSlot(spec) {
    if (!spec.alert || !spec.alert.message) return null;
    const cls = spec.alert.level === 'error' ? 'err' : 'note';
    const box = el('div', 'callout ' + cls);
    box.append(el('div', 'callout-body', spec.alert.message));
    return box;
  }

  const WORKER_SLOTS = [
    { id: 'metrics', render: renderMetricsSlot },
    { id: 'activeTool', render: renderActiveToolSlot },
    { id: 'children', render: renderChildrenSlot },
    { id: 'pendingInput', render: renderPendingInputSlot },
    { id: 'uiBlocks', render: renderUiBlocksSlot },
    { id: 'alert', render: renderAlertSlot }
  ];

  // ---- VIEW_REGISTRY ----
  function renderReceiptView(spec) {
    if (spec.sessionId) state.sessionId = spec.sessionId;
    syncTimers(false);
    return [
      kit.renderInlineReceipt(spec, {
        locale: activeLocale(),
        statusLabel,
        tip: state.sessionId ? L().openDrawerTip : undefined,
        onOpen: state.sessionId ? () => { void APP_ACTIONS.focus(state.sessionId, ''); } : null
      })
    ];
  }

  function renderBatchView(spec) {
    syncTimers(false);
    const dict = L();
    const head = el('div', 'head');
    const left = el('div', 'head-left');
    left.append(el('span', 'title-static', dict.batchTitle));
    if (spec.batchId) left.append(el('span', 'model', spec.batchId));
    const right = el('div', 'head-right');
    right.append(
      el('span', 'elapsed', (spec.completedCount || 0) + '/' + (spec.totalCount || 0)),
      makeBadge(spec.status, spec.pendingCount > 0 ? dict.waitingCount(spec.pendingCount) : statusLabel('completed'))
    );
    head.append(left, right);

    const nodes = [head];
    const members = Array.isArray(spec.members) ? spec.members : [];
    if (members.length) {
      const rows = el('div', 'rows');
      for (const m of members) {
        const btn = el('button', 'row row-btn');
        btn.type = 'button';
        const rm = el('div', 'row-main');
        rm.append(makeBadge(m.status), el('span', 'row-name', m.role || m.sessionId));
        if (m.model) rm.append(el('span', 'row-sub', m.model));
        const rr = el('div', 'row-right');
        const dur = fmtDur(m.durationMs);
        if (dur) rr.append(el('span', '', dur));
        rr.append(el('span', 'chev', '›'));
        btn.append(rm, rr);
        btn.onclick = () => { void APP_ACTIONS.focus(m.sessionId, ''); };
        rows.append(btn);
      }
      nodes.push(rows);
    }
    return nodes;
  }

  function renderCatalogView(spec) {
    syncTimers(false);
    const dict = L();
    const h = spec.header || {};
    const head = el('div', 'head');
    const left = el('div', 'head-left');
    left.append(el('span', 'title-static', h.title || dict.catalogFallback));
    if (h.codeTag) left.append(el('span', 'model', h.codeTag));
    const right = el('div', 'head-right');
    const badge = makeBadge(h.status || 'ready', h.statusLabel || dict.readyLabel);
    if (h.statusTip) badge.title = h.statusTip;
    right.append(badge);
    head.append(left, right);

    const nodes = [head];
    if (Array.isArray(spec.kv) && spec.kv.length) {
      const kv = el('div', 'kv-bar');
      for (const it of spec.kv) {
        const item = el('span', 'kv-item');
        item.append(el('span', '', it.label), el('span', 'kv-val', it.value));
        kv.append(item);
      }
      nodes.push(kv);
    }

    const backends = Array.isArray(spec.backends) ? spec.backends : [];
    if (backends.length) {
      const rows = el('div', 'rows');
      for (const b of backends) {
        const open = state.expandedBackends.has(b.key);
        const groups = Array.isArray(b.groups) ? b.groups : [];
        const hasGroups = groups.length > 0;
        const btn = el('button', 'row row-btn');
        btn.type = 'button';
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        const rm = el('div', 'row-main');
        const dot = el('span', 'dot');
        dot.style.color = b.available ? 'var(--ok)' : 'var(--fg-dim)';
        rm.append(dot, el('span', 'row-name', b.name));
        if (b.version) rm.append(el('span', 'row-ver', b.version));
        const rr = el('div', 'row-right');
        rr.append(el('span', '', b.meta || ''));
        if (hasGroups) {
          const chev = el('span', 'chev' + (open ? ' open' : ''), '›');
          chev.setAttribute('aria-hidden', 'true');
          rr.append(chev);
        }
        btn.append(rm, rr);
        btn.onclick = () => {
          if (!hasGroups) return;
          if (state.expandedBackends.has(b.key)) state.expandedBackends.delete(b.key);
          else state.expandedBackends.add(b.key);
          render(spec);
        };
        rows.append(btn);
        if (open && hasGroups) {
          const panel = el('div', 'group-panel');
          const effDescs = b.effortDescriptions || {};
          for (const g of groups) {
            const block = el('div', 'group-block');
            const meta = el('div', 'group-meta');
            if (g.contextWindow) meta.append(el('span', 'group-pill', dict.ctxPrefix + fmtCtx(g.contextWindow)));
            if (Array.isArray(g.efforts) && g.efforts.length) {
              const effNames = g.efforts.map(e => typeof e === 'string' ? e : e.effort);
              const effEl = el('span', 'group-pill', dict.effortPrefix + effNames.join(' / '));
              effEl.title = g.efforts.map(e => {
                const name = typeof e === 'string' ? e : e.effort;
                const d = (typeof e === 'object' && e.description) || effDescs[name] || '';
                return d ? (name + ': ' + d) : name;
              }).join('\\n');
              meta.append(effEl);
            }
            if (Array.isArray(g.serviceTiers) && g.serviceTiers.length) {
              const tierNames = g.serviceTiers.map(t => typeof t === 'string' ? t : (t.name ? (t.tier + ' (' + t.name + ')') : t.tier));
              const tierEl = el('span', 'group-pill', dict.tierPrefix + tierNames.join(' / '));
              tierEl.title = g.serviceTiers.map(t => typeof t === 'string' ? t : [t.tier, t.name, t.description].filter(Boolean).join(' - ')).join('\\n');
              meta.append(tierEl);
            }
            if (meta.childNodes.length) block.append(meta);
            const grid = el('div', 'model-grid');
            for (const m of (Array.isArray(g.models) ? g.models : [])) {
              const mName = typeof m === 'string' ? m : m.model;
              const tag = el('span', 'model-tag', mName);
              if (typeof m === 'object' && m) {
                const tips = [];
                if (m.defaultEffort) tips.push(dict.defaultEffortPrefix + m.defaultEffort);
                if (m.description) tips.push(m.description);
                if (tips.length) tag.title = tips.join('\\n');
              }
              grid.append(tag);
            }
            block.append(grid);
            panel.append(block);
          }
          rows.append(panel);
        }
      }
      nodes.push(rows);
    }

    const active = Array.isArray(spec.activeWorkers) ? spec.activeWorkers : [];
    if (active.length) {
      const rows = el('div', 'rows');
      for (const w of active) {
        const btn = el('button', 'row row-btn');
        btn.type = 'button';
        const rm = el('div', 'row-main');
        rm.append(makeBadge(w.status), el('span', 'row-name', w.role || w.sessionId));
        if (w.target) rm.append(el('span', 'row-sub', w.target));
        const rr = el('div', 'row-right');
        const dur = fmtDur(w.durationMs);
        if (dur) rr.append(el('span', '', dur));
        rr.append(el('span', 'chev', '›'));
        btn.append(rm, rr);
        btn.onclick = () => { void APP_ACTIONS.focus(w.sessionId, ''); };
        rows.append(btn);
      }
      nodes.push(rows);
    }
    return nodes;
  }

  function renderWorkerView(spec) {
    if (spec.sessionId) state.sessionId = spec.sessionId;
    const dict = L();
    const h = spec.header || {};
    const status = String(h.status || 'running');
    const isRunning = status === 'running' || status === 'starting';

    if (Number(h.startedAt) > 0) state.startedAtMs = Number(h.startedAt);
    else if (isRunning && !state.startedAtMs) state.startedAtMs = Date.now() - (Number(h.durationMs) || 0);

    const tokMetric = Array.isArray(spec.metrics) ? spec.metrics.find(m => m && m.icon === 'tokens') : null;
    const totalTok = Number(tokMetric?.rawTotal) || 0;
    if (isRunning && totalTok > state.prevTotalTokens && state.prevTotalTokens > 0) {
      state.tokenDelta = totalTok - state.prevTotalTokens;
      state.tokenDeltaUntil = Date.now() + 2400;
    }
    if (totalTok > 0) state.prevTotalTokens = totalTok;

    syncTimers(isRunning, status === 'needs_input');

    const head = el('div', 'head');
    const left = el('div', 'head-left');
    if (spec.canFocus && state.sessionId) {
      const btn = el('button', 'title-btn', h.title || state.sessionId);
      btn.type = 'button';
      btn.title = dict.openDrawerTip;
      btn.onclick = () => { void APP_ACTIONS.focus(state.sessionId, ''); };
      left.append(btn);
    } else {
      left.append(el('span', 'title-static', h.title || dict.subagent));
    }
    if (h.codeTag) {
      const mEl = el('span', 'model', h.codeTag);
      if (h.codeTip) mEl.title = h.codeTip;
      left.append(mEl);
    }
    for (const pill of (Array.isArray(h.pills) ? h.pills : [])) {
      const pEl = el('span', 'meta-pill');
      if (pill.tip) pEl.title = pill.tip;
      const ico = pill.icon ? makeIcon(pill.icon) : null;
      if (ico) pEl.append(ico);
      pEl.append(el('span', '', pill.text || ''));
      left.append(pEl);
    }

    const right = el('div', 'head-right');
    right.append(makeBadge(status));
    const durText = isRunning && state.startedAtMs > 0
      ? fmtDur(Math.max(Number(h.durationMs) || 0, Date.now() - state.startedAtMs))
      : fmtDur(h.durationMs);
    const elapsedEl = el('span', 'elapsed', durText);
    if (isRunning) elapsedEl.id = 'pt-live-elapsed';
    if (durText || isRunning) right.append(elapsedEl);
    if (h.canAbort && state.sessionId) {
      const stopBtn = el('button', 'inline-stop', state.aborting ? dict.stopping : dict.stop);
      stopBtn.type = 'button';
      stopBtn.disabled = state.aborting;
      stopBtn.onclick = () => { void APP_ACTIONS.abort(state.sessionId); };
      right.append(stopBtn);
    } else if (h.canResume && state.sessionId) {
      const resumeBtn = el('button', 'inline-resume', state.resuming ? dict.resuming : dict.resume);
      resumeBtn.type = 'button';
      resumeBtn.disabled = state.resuming;
      resumeBtn.onclick = () => { void APP_ACTIONS.resume(state.sessionId); };
      right.append(resumeBtn);
    }
    head.append(left, right);

    const nodes = [head];
    const ctx = { status, isRunning };
    for (const slot of WORKER_SLOTS) {
      const rendered = slot.render(spec, ctx);
      if (rendered) nodes.push(rendered);
    }
    return nodes;
  }

  const VIEW_REGISTRY = {
    receipt: renderReceiptView,
    batch: renderBatchView,
    catalog: renderCatalogView,
    worker: renderWorkerView
  };

  function renderLoading(args) {
    const dict = L();
    const root = document.getElementById('root');
    root.className = 'shell';
    const head = el('div', 'head');
    const left = el('div', 'head-left');
    left.append(el('span', 'title-static', args?.role || (args?.sessionId ? dict.resumeLoading : dict.startLoading)));
    if (args?.target) left.append(el('span', 'model', args.target));
    head.append(left, makeBadge('running', statusLabel('starting')));
    root.replaceChildren(head);
    if (bridge) bridge.reportSize();
  }

  function render(spec) {
    state.lastSpec = spec;
    const root = document.getElementById('root');
    if (!spec || typeof spec !== 'object') {
      root.className = 'shell';
      root.replaceChildren(el('div', 'loading', L().noStatus));
      if (bridge) bridge.reportSize();
      return;
    }
    if (spec.locale) {
      const norm = normalizeLocale(spec.locale);
      if (norm) state.specLocale = norm;
    }
    if (spec.ui) kit.applyUiTypography(spec.ui);
    root.className = spec.view === 'receipt' ? 'shell bare' : 'shell';
    const renderer = VIEW_REGISTRY[spec.view] || VIEW_REGISTRY.worker;
    root.replaceChildren(...renderer(spec));
    if (bridge) bridge.reportSize();
  }

  bridge = kit.createBridge({
    appName: 'agy-powertools-subagent-card',
    appVersion: '2.1.0',
    onHostContext: () => {
      if (!state.specLocale && state.lastSpec) render(state.lastSpec);
    },
    onToolInput: args => {
      if (!state.lastSpec) renderLoading(args);
    },
    onToolResult: params => {
      const spec = extractSpec(params);
      if (spec) {
        render(spec);
        const st = String((spec.header && spec.header.status) || '');
        if (spec.view === 'worker' && spec.sessionId && (st === 'running' || st === 'starting' || st === 'needs_input')) {
          void APP_ACTIONS.snapshot(spec.sessionId);
        }
      }
    },
    onToolCancelled: () => {
      syncTimers(false);
      if (state.lastSpec) {
        render({ ...state.lastSpec, header: { ...(state.lastSpec.header || {}), status: 'aborted', canAbort: false } });
      }
    }
  });
})();
`;

export const MCP_APP_CARD_HTML = createMcpAppHtml({
  title: 'Powertools Subagents',
  script: CARD_SCRIPT
});
