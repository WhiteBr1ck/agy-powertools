// Backend-agnostic MCP App Card Spec builder (schemaVersion: 1).
// Projects unified worker / batch / catalog tool payloads into a clean declarative CardSpec
// consumed by `lib/mcp-app-card.mjs` without leaking backend-specific logic into the UI renderer.

import {
  buildInlineReceiptSpec,
  normalizeCardLocale,
  normalizeUiTypography
} from './mcp-app-kit.mjs';

export const CARD_SPEC_SCHEMA_VERSION = 1;
export { normalizeCardLocale };

const SPEC_STRINGS = Object.freeze({
  'zh-CN': {
    perm: {
      'read-only': '只读',
      'workspace-write': '工作区读写',
      'workspace-exec': '工作区执行',
      'full-access': '完全权限'
    },
    allowOverride: '允许覆盖',
    lockedDefault: '锁定默认',
    modelsCount: n => `${n} 个模型`,
    notDetected: '未检测到',
    unavailable: '不可用',
    kvPermission: '权限',
    kvModelPolicy: '模型策略',
    kvEffort: '思考强度',
    kvRunning: '运行中',
    catalogTitle: '子智能体状态',
    statusDisabled: '未启用',
    statusReady: '已就绪',
    statusPolling: '轮询模式',
    tipDisabled: '子智能体已在设置中关闭',
    tipWakeReady: '后台子代理完成后会自动推送唤醒主对话',
    tipPolling: '当前未启用原生推送，长任务需手动等待',
    subagentFallback: '子智能体',
    childFallback: '子代理',
    oneShotTitle: '一次性提问',
    quickAskTitle: '快速提问',
    ephemeralTag: '一次性',
    tipPermission: p => `工作区权限: ${p}`,
    tipEffort: e => `思考强度: ${e}`,
    tipTokens: '累计 Token 用量',
    countingTokens: '统计中',
    tipCountingTokens: '等待首个用量回报',
    unitContext: '上下文',
    tipContext: (used, max) => `上下文占用 ${used} / ${max}`,
    unitCache: '缓存',
    tipCache: 'Prompt 缓存命中率',
    tipSpeed: '生成速度',
    stepsVal: n => `${n} 步`,
    tipSteps: '执行步数',
    filesVal: n => `${n} 文件`,
    tipFiles: '文件改动统计'
  },
  'zh-TW': {
    perm: {
      'read-only': '唯讀',
      'workspace-write': '工作區讀寫',
      'workspace-exec': '工作區執行',
      'full-access': '完整權限'
    },
    allowOverride: '允許覆蓋',
    lockedDefault: '鎖定預設',
    modelsCount: n => `${n} 個模型`,
    notDetected: '未偵測到',
    unavailable: '不可用',
    kvPermission: '權限',
    kvModelPolicy: '模型策略',
    kvEffort: '思考強度',
    kvRunning: '執行中',
    catalogTitle: '子智能體狀態',
    statusDisabled: '未啟用',
    statusReady: '已就緒',
    statusPolling: '輪詢模式',
    tipDisabled: '子智能體已在設定中關閉',
    tipWakeReady: '背景子代理完成後會自動推送喚醒主對話',
    tipPolling: '目前未啟用原生推送，長任務需手動等待',
    subagentFallback: '子智能體',
    childFallback: '子代理',
    oneShotTitle: '一次性提問',
    quickAskTitle: '快速提問',
    ephemeralTag: '一次性',
    tipPermission: p => `工作區權限: ${p}`,
    tipEffort: e => `思考強度: ${e}`,
    tipTokens: '累計 Token 用量',
    countingTokens: '統計中',
    tipCountingTokens: '等待首筆用量回報',
    unitContext: '上下文',
    tipContext: (used, max) => `上下文佔用 ${used} / ${max}`,
    unitCache: '快取',
    tipCache: 'Prompt 快取命中率',
    tipSpeed: '生成速度',
    stepsVal: n => `${n} 步`,
    tipSteps: '執行步數',
    filesVal: n => `${n} 檔案`,
    tipFiles: '檔案變更統計'
  },
  en: {
    perm: {
      'read-only': 'Read-only',
      'workspace-write': 'Workspace write',
      'workspace-exec': 'Workspace exec',
      'full-access': 'Full access'
    },
    allowOverride: 'Override allowed',
    lockedDefault: 'Locked default',
    modelsCount: n => `${n} ${n === 1 ? 'model' : 'models'}`,
    notDetected: 'Not detected',
    unavailable: 'Unavailable',
    kvPermission: 'Permission',
    kvModelPolicy: 'Model policy',
    kvEffort: 'Effort',
    kvRunning: 'Running',
    catalogTitle: 'Subagent status',
    statusDisabled: 'Disabled',
    statusReady: 'Ready',
    statusPolling: 'Polling',
    tipDisabled: 'External subagents are disabled in Settings',
    tipWakeReady: 'Background workers wake the main conversation automatically on completion',
    tipPolling: 'Native push wakeup unavailable; long runs require explicit wait',
    subagentFallback: 'Subagent',
    childFallback: 'Subagent',
    oneShotTitle: 'One-shot ask',
    quickAskTitle: 'Quick ask',
    ephemeralTag: 'Ephemeral',
    tipPermission: p => `Workspace permission: ${p}`,
    tipEffort: e => `Reasoning effort: ${e}`,
    tipTokens: 'Total token usage',
    countingTokens: 'Measuring',
    tipCountingTokens: 'Waiting for first usage report',
    unitContext: 'ctx',
    tipContext: (used, max) => `Context window ${used} / ${max}`,
    unitCache: 'cache',
    tipCache: 'Prompt cache hit rate',
    tipSpeed: 'Generation speed',
    stepsVal: n => `${n} ${n === 1 ? 'step' : 'steps'}`,
    tipSteps: 'Execution steps',
    filesVal: n => `${n} ${n === 1 ? 'file' : 'files'}`,
    tipFiles: 'Touched files'
  }
});

const ALLOWED_ICONS = new Set([
  'shield', 'spark', 'tokens', 'gauge', 'zap', 'steps', 'file', 'tool', 'branch'
]);

function safeIcon(name) {
  return ALLOWED_ICONS.has(name) ? name : '';
}

function fmtCompactNum(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

function fmtCtx(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v >= 1_000_000) {
    return (v >= 1_048_576 && v % 1_048_576 === 0)
      ? `${v / 1_048_576}M`
      : `${(v / 1_000_000).toFixed(v % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  return `${Math.round(v / 1000)}k`;
}

function normalizeUiBlocks(rawBlocks) {
  if (!Array.isArray(rawBlocks) || !rawBlocks.length) return [];
  const out = [];
  for (const blk of rawBlocks.slice(0, 3)) {
    if (!blk || typeof blk !== 'object') continue;
    if (blk.type === 'kv' && Array.isArray(blk.items) && blk.items.length) {
      const items = blk.items.slice(0, 6)
        .filter(it => it && typeof it.label === 'string' && it.label.trim())
        .map(it => ({
          label: it.label.trim().slice(0, 40),
          value: String(it.value ?? '').slice(0, 80),
          ...(safeIcon(it.icon) ? { icon: safeIcon(it.icon) } : {})
        }));
      if (items.length) out.push({ type: 'kv', items });
    } else if (blk.type === 'chips' && Array.isArray(blk.items) && blk.items.length) {
      const items = blk.items.slice(0, 6)
        .filter(it => it && typeof it.label === 'string' && it.label.trim())
        .map(it => ({
          label: it.label.trim().slice(0, 48),
          ...(it.action && typeof it.action === 'object' && it.action.type === 'focus'
            ? {
                action: {
                  type: 'focus',
                  sessionId: typeof it.action.sessionId === 'string' ? it.action.sessionId : '',
                  childThreadId: typeof it.action.childThreadId === 'string' ? it.action.childThreadId : ''
                }
              }
            : {})
        }));
      if (items.length) {
        out.push({
          type: 'chips',
          ...(typeof blk.label === 'string' && blk.label.trim() ? { label: blk.label.trim().slice(0, 32) } : {}),
          items
        });
      }
    } else if (blk.type === 'note' && typeof blk.text === 'string' && blk.text.trim()) {
      out.push({ type: 'note', text: blk.text.trim().slice(0, 240) });
    }
  }
  return out;
}

function buildCatalogSpec(data, lang) {
  const s = SPEC_STRINGS[lang] || SPEC_STRINGS.en;
  const cfgTarget = data.configured?.target || data.settings?.externalWorkerTarget || '';
  const wakeReady = Boolean(data.wakeupCapability?.nativePushAvailable);
  const permKey = data.configured?.permissionCeiling || data.settings?.externalPermission || 'read-only';
  const perm = s.perm[permKey] || permKey;
  const lockText = data.configured?.allowModelOverride ? s.allowOverride : s.lockedDefault;

  const toGroups = obj => Array.isArray(obj.modelGroups)
    ? obj.modelGroups
    : (Array.isArray(obj.models) && obj.models.length ? [{ models: obj.models }] : []);
  const countModels = obj => Number.isFinite(Number(obj.modelCount))
    ? Number(obj.modelCount)
    : (Array.isArray(obj.modelGroups)
        ? obj.modelGroups.reduce((sum, g) => sum + (Array.isArray(g.models) ? g.models.length : 0), 0)
        : (Array.isArray(obj.models) ? obj.models.length : 0));

  const backends = [];
  const builtinCatalogs = [
    ['codex', 'OpenAI Codex', data.codex],
    ['claude', 'Claude Code', data.claude?.probed || data.claude?.available ? data.claude : null]
  ];
  for (const [key, name, info] of builtinCatalogs) {
    if (!info || typeof info !== 'object') continue;
    const cnt = countModels(info);
    backends.push({
      key,
      name,
      version: info.available && info.version ? `v${info.version}` : '',
      available: Boolean(info.available),
      meta: info.available ? s.modelsCount(cnt) : s.notDetected,
      groups: toGroups(info),
      effortDescriptions: (info.effortDescriptions && typeof info.effortDescriptions === 'object') ? info.effortDescriptions : {}
    });
  }
  if (Array.isArray(data.companions)) {
    for (const c of data.companions) {
      if (!c || typeof c !== 'object') continue;
      const cnt = countModels(c);
      backends.push({
        key: `mod:${c.id}`,
        name: c.displayName || c.id || 'Companion',
        version: c.available && c.version ? `v${c.version}` : '',
        available: Boolean(c.available),
        meta: c.available ? s.modelsCount(cnt) : (c.error || s.unavailable),
        groups: toGroups(c),
        effortDescriptions: (c.effortDescriptions && typeof c.effortDescriptions === 'object') ? c.effortDescriptions : {}
      });
    }
  }
  if (Array.isArray(data.providers)) {
    for (const p of data.providers) {
      if (!p || typeof p !== 'object') continue;
      const list = Array.isArray(p.models) ? p.models : [];
      backends.push({
        key: `prov:${p.id}`,
        name: p.name || p.id || 'Provider',
        version: 'Direct-API',
        available: true,
        meta: s.modelsCount(list.length),
        groups: list.length ? [{ models: list }] : [],
        effortDescriptions: {}
      });
    }
  }

  const kv = [
    { label: s.kvPermission, value: perm },
    { label: s.kvModelPolicy, value: lockText }
  ];
  if (data.configured?.reasoningEffort) {
    kv.push({ label: s.kvEffort, value: String(data.configured.reasoningEffort) });
  }
  kv.push({ label: s.kvRunning, value: String(data.totalActiveCount || (data.activeWorkers || []).length || 0) });

  const activeWorkers = Array.isArray(data.activeWorkers)
    ? data.activeWorkers.map(w => ({
        sessionId: String(w.sessionId || ''),
        role: String(w.role || w.sessionId || s.subagentFallback),
        target: String(w.target || ''),
        status: String(w.status || 'running'),
        durationMs: Number(w.durationMs) || 0
      }))
    : [];

  return {
    schemaVersion: CARD_SPEC_SCHEMA_VERSION,
    locale: lang,
    view: 'catalog',
    header: {
      title: s.catalogTitle,
      codeTag: cfgTarget,
      status: data.enabled === false ? 'aborted' : (wakeReady ? 'ready' : 'running'),
      statusLabel: data.enabled === false ? s.statusDisabled : (wakeReady ? s.statusReady : s.statusPolling),
      statusTip: data.enabled === false ? s.tipDisabled : (wakeReady ? s.tipWakeReady : s.tipPolling)
    },
    kv,
    backends,
    activeWorkers
  };
}

function buildBatchSpec(data, lang) {
  const s = SPEC_STRINGS[lang] || SPEC_STRINGS.en;
  const members = Array.isArray(data.members)
    ? data.members.map(m => ({
        sessionId: String(m.sessionId || ''),
        role: String(m.role || m.sessionId || s.subagentFallback),
        model: String(m.model || ''),
        status: String(m.status || 'running'),
        stillRunning: Boolean(m.stillRunning || m.status === 'running' || m.status === 'starting'),
        durationMs: Number(m.durationMs) || 0
      }))
    : [];
  const pendingCount = Number.isFinite(Number(data.pendingCount))
    ? Number(data.pendingCount)
    : members.filter(m => m.stillRunning).length;
  const overall = pendingCount > 0
    ? 'running'
    : (members.some(m => m.status === 'failed' || m.status === 'timeout') ? 'failed' : 'completed');

  if (pendingCount === 0 && members.length > 0) {
    const titles = members.map(m => m.role || m.sessionId).filter(Boolean);
    const maxDur = members.reduce((mx, m) => Math.max(mx, Number(m.durationMs) || 0), 0);
    return buildInlineReceiptSpec({
      titles,
      sessionId: members[0]?.sessionId || '',
      status: overall,
      durationMs: maxDur,
      locale: lang,
      schemaVersion: CARD_SPEC_SCHEMA_VERSION
    });
  }

  return {
    schemaVersion: CARD_SPEC_SCHEMA_VERSION,
    locale: lang,
    view: 'batch',
    batchId: String(data.batchId || ''),
    completedCount: Math.max(0, members.length - pendingCount),
    totalCount: members.length,
    pendingCount,
    status: overall,
    members
  };
}

function buildReceiptSpec(data, lang) {
  const status = String(data.status || (data.ok === false ? 'failed' : 'completed'));
  return buildInlineReceiptSpec({
    title: data.role || data.sessionId || '',
    sessionId: data.sessionId || '',
    status,
    durationMs: Number(data.durationMs) || 0,
    locale: lang,
    schemaVersion: CARD_SPEC_SCHEMA_VERSION
  });
}

function buildWorkerSpec(data, lang) {
  const s = SPEC_STRINGS[lang] || SPEC_STRINGS.en;
  const sessionId = String(data.sessionId || '');
  const status = String(data.status || (data.ok === false ? 'failed' : (data.stillRunning ? 'running' : 'completed')));
  const isRunning = status === 'running' || status === 'starting';
  const isInterruptible = isRunning || status === 'needs_input';
  const snap = (data.liveSnapshot && typeof data.liveSnapshot === 'object') ? data.liveSnapshot : {};

  const pills = [];
  const permKey = data.effectivePermission || data.permission || '';
  const perm = s.perm[permKey] || permKey;
  if (perm) pills.push({ icon: 'shield', text: perm, tip: s.tipPermission(perm) });
  if (data.reasoningEffort) pills.push({ icon: 'spark', text: String(data.reasoningEffort), tip: s.tipEffort(String(data.reasoningEffort)) });
  if (data.ephemeral) pills.push({ icon: '', text: s.ephemeralTag });

  const metrics = [];
  const totalTok = Number(data.usage?.totalTokens || ((Number(data.usage?.inputTokens) || 0) + (Number(data.usage?.outputTokens) || 0)));
  if (totalTok > 0) {
    metrics.push({ icon: 'tokens', value: fmtCompactNum(totalTok), unit: 'tok', tip: s.tipTokens, rawTotal: totalTok });
  } else if (isRunning) {
    metrics.push({ icon: 'tokens', value: s.countingTokens, unit: '', tip: s.tipCountingTokens, rawTotal: 0 });
  }

  const cw = (data.contextWindow && typeof data.contextWindow === 'object') ? data.contextWindow : null;
  if (cw && Number(cw.usedTokens) > 0 && Number(cw.maxTokens) > 0) {
    const pct = Number.isFinite(Number(cw.usedPercent)) ? `${Number(cw.usedPercent).toFixed(1)}%` : fmtCompactNum(cw.usedTokens);
    metrics.push({
      icon: 'gauge',
      value: pct,
      unit: s.unitContext,
      tip: s.tipContext(fmtCompactNum(cw.usedTokens), fmtCtx(cw.maxTokens))
    });
    if (Number(cw.cacheHitPercent) > 0) {
      metrics.push({ icon: 'zap', value: `${Math.round(Number(cw.cacheHitPercent))}%`, unit: s.unitCache, tip: s.tipCache });
    }
  }

  if (Number(data.speedTps) > 0) {
    metrics.push({ icon: 'zap', value: Number(data.speedTps).toFixed(1), unit: 't/s', tip: s.tipSpeed });
  }

  const steps = Number(data.steps || data.step || 0);
  if (steps > 0) {
    metrics.push({ icon: 'steps', value: s.stepsVal(steps), unit: '', tip: s.tipSteps });
  }

  const files = Array.isArray(data.touchedFiles) ? data.touchedFiles.length : 0;
  const added = Number(data.totalAdded) || 0;
  const removed = Number(data.totalRemoved) || 0;
  if (files > 0 || added > 0 || removed > 0) {
    metrics.push({ icon: 'file', value: s.filesVal(files), added, removed, tip: s.tipFiles });
  }

  const rawChildren = (Array.isArray(snap.children) && snap.children.length)
    ? snap.children
    : (Array.isArray(snap.activeChildren) && snap.activeChildren.length
        ? snap.activeChildren
        : (Array.isArray(data.children) ? data.children : []));

  const children = rawChildren
    .filter(c => c && typeof c === 'object')
    .map(c => ({
      id: String(c.threadId || c.id || ''),
      label: String(c.nickname || c.label || (c.threadId ? String(c.threadId).slice(0, 10) : s.childFallback)),
      status: String(c.status || 'running'),
      currentTool: typeof c.currentTool === 'string' ? c.currentTool : ''
    }));

  const currentTool = (isRunning && snap.currentTool && typeof snap.currentTool === 'object' && snap.currentTool.name)
    ? { name: String(snap.currentTool.name), target: String(snap.currentTool.target || '') }
    : null;

  const rawPending = snap.pendingInput || data.pendingInput;
  const pendingInput = (rawPending && typeof rawPending === 'object' && rawPending.prompt)
    ? {
        prompt: String(rawPending.prompt),
        options: Array.isArray(rawPending.options)
          ? rawPending.options.slice(0, 6).map(o => (typeof o === 'string' ? o : String(o?.label || ''))).filter(Boolean)
          : []
      }
    : null;

  const rawAlert = (snap.lastAlert && typeof snap.lastAlert === 'object') ? snap.lastAlert : null;
  const alertMsg = String((rawAlert && rawAlert.message) || data.error || '').trim();
  const alert = alertMsg
    ? {
        level: (Boolean(data.error) || rawAlert?.level === 'error' || status === 'failed' || status === 'timeout') ? 'error' : 'warn',
        message: alertMsg
      }
    : null;

  return {
    schemaVersion: CARD_SPEC_SCHEMA_VERSION,
    locale: lang,
    view: 'worker',
    sessionId,
    canFocus: Boolean(sessionId && !data.ephemeral),
    header: {
      title: String(data.role || (data.ephemeral ? s.oneShotTitle : (sessionId || s.quickAskTitle))),
      codeTag: String(data.model || data.target || ''),
      codeTip: data.providerName ? `${data.providerName} / ${data.model || data.target || ''}` : '',
      pills,
      status,
      durationMs: Number(data.durationMs) || 0,
      startedAt: Number(data.startedAt) || 0,
      canAbort: Boolean(sessionId && isInterruptible)
    },
    metrics,
    activeTool: currentTool,
    children,
    pendingInput,
    uiBlocks: normalizeUiBlocks(snap.uiBlocks || data.uiBlocks),
    alert
  };
}

export function buildMcpCardSpec({ toolName = '', args = {}, payload = null, locale = 'zh-CN', ui = null } = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const lang = normalizeCardLocale(locale);
  let spec = null;
  if (toolName === 'external_list_workers') spec = buildCatalogSpec(payload, lang);
  else if (toolName === 'external_wait_workers') spec = buildBatchSpec(payload, lang);
  else {
    const isTerminalPickup = toolName === 'external_worker_run'
      && Boolean(args?.waitOnly)
      && payload.stillRunning !== true
      && payload.status !== 'running'
      && payload.status !== 'needs_input';
    if (isTerminalPickup) spec = buildReceiptSpec(payload, lang);
    else if (
      toolName === 'external_worker_run'
      || toolName === 'external_ask'
      || toolName === 'ui_get_worker_snapshot'
    ) {
      spec = buildWorkerSpec(payload, lang);
    }
  }
  if (!spec) return null;
  const cleanUi = normalizeUiTypography(ui);
  if (Object.keys(cleanUi).length) spec.ui = cleanUi;
  return spec;
}
