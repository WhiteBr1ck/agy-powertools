// Unified external worker state model & backward-compatible projections.
// New backends (codex app-server, pi rpc, etc.) target this clean schema;
// legacy MCP / disk shapes are projected through thin compatibility helpers.

const VALID_CHILD_STATUSES = new Set([
  'starting',
  'running',
  'needs_input',
  'completed',
  'failed',
  'timeout',
  'aborted'
]);

const VALID_ALERT_LEVELS = new Set(['info', 'warn', 'error']);
const VALID_INPUT_KINDS = new Set(['select', 'confirm', 'input', 'editor']);

function clampText(value, maxChars) {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(/\r\n?/g, '\n').trim();
  if (!trimmed) return '';
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function finiteNonNegInt(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback;
}

export function normalizeToolActivity(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const name = clampText(String(raw.name || raw.tool || ''), 64);
  if (!name) return null;
  const target = clampText(String(raw.target || raw.path || raw.command || raw.summary || ''), 120);
  const startedAt = finiteNonNegInt(raw.startedAt, 0);
  const explicitElapsed = Number(raw.elapsedMs);
  const elapsedMs = Number.isFinite(explicitElapsed) && explicitElapsed >= 0
    ? Math.floor(explicitElapsed)
    : (startedAt > 0 ? Math.max(0, nowMs - startedAt) : 0);
  return {
    name,
    ...(target ? { target } : {}),
    ...(elapsedMs > 0 ? { elapsedMs } : {})
  };
}

export function normalizeWorkerAlert(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const message = clampText(String(raw.message || ''), 240);
  if (!message) return null;
  const rawLevel = typeof raw.level === 'string' ? raw.level.trim().toLowerCase() : 'warn';
  const level = VALID_ALERT_LEVELS.has(rawLevel) ? rawLevel : 'warn';
  const code = clampText(String(raw.code || ''), 64);
  const at = finiteNonNegInt(raw.at, nowMs);
  return {
    level,
    ...(code ? { code } : {}),
    message,
    at
  };
}

export function normalizePendingInput(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const requestId = clampText(String(raw.requestId || raw.id || ''), 96);
  const prompt = clampText(String(raw.prompt || raw.question || raw.message || ''), 320);
  if (!requestId || !prompt) return null;
  const rawKind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : 'input';
  const kind = VALID_INPUT_KINDS.has(rawKind) ? rawKind : 'input';
  const options = Array.isArray(raw.options)
    ? raw.options
      .map(item => clampText(typeof item === 'string' ? item : String(item?.label || item?.value || ''), 80))
      .filter(Boolean)
      .slice(0, 8)
    : [];
  const createdAt = finiteNonNegInt(raw.createdAt, nowMs);
  return {
    requestId,
    kind,
    prompt,
    ...(options.length > 0 ? { options } : {}),
    createdAt
  };
}

function normalizeChildContextWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const maxTokens = finiteNonNegInt(raw.maxTokens, 0);
  const usedTokens = finiteNonNegInt(raw.usedTokens, 0);
  if (!(maxTokens > 0 || usedTokens > 0)) return null;
  const cachedTokens = finiteNonNegInt(raw.cachedTokens, 0);
  const newInputTokens = finiteNonNegInt(raw.newInputTokens, Math.max(0, usedTokens - cachedTokens));
  const usedPercent = Number.isFinite(Number(raw.usedPercent))
    ? Math.min(100, Math.max(0, Math.round(Number(raw.usedPercent) * 10) / 10))
    : (maxTokens > 0 ? Math.min(100, Math.round((usedTokens / maxTokens) * 1000) / 10) : null);
  const cacheHitPercent = Number.isFinite(Number(raw.cacheHitPercent))
    ? Math.min(100, Math.max(0, Math.round(Number(raw.cacheHitPercent) * 10) / 10))
    : (usedTokens > 0 ? Math.min(100, Math.round((Math.min(usedTokens, cachedTokens) / usedTokens) * 1000) / 10) : null);
  return {
    usedTokens,
    cachedTokens,
    newInputTokens,
    maxTokens,
    ...(usedPercent != null ? { usedPercent } : {}),
    ...(cacheHitPercent != null ? { cacheHitPercent } : {})
  };
}

export function normalizeChildWorker(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const threadId = clampText(String(raw.threadId || raw.id || ''), 128);
  if (!threadId) return null;
  const parentThreadId = clampText(String(raw.parentThreadId || ''), 128);
  const nickname = clampText(String(raw.nickname || raw.agentNickname || raw.name || threadId.slice(0, 12)), 48);
  const role = clampText(String(raw.role || raw.agentRole || ''), 64);
  const model = clampText(String(raw.model || ''), 128);
  const reasoningEffort = clampText(String(raw.reasoningEffort || raw.reasoning_effort || ''), 32);
  const depth = Math.min(8, Math.max(1, finiteNonNegInt(raw.depth, 1)));
  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : 'running';
  const status = VALID_CHILD_STATUSES.has(rawStatus) ? rawStatus : 'running';
  const phase = clampText(String(raw.phase || status), 32) || status;
  const startedAt = finiteNonNegInt(raw.startedAt, nowMs);
  const updatedAt = finiteNonNegInt(raw.updatedAt, startedAt);
  const rawDuration = Number(raw.durationMs);
  const durationMs = Number.isFinite(rawDuration) && rawDuration >= 0 ? Math.floor(rawDuration) : null;
  const currentTool = normalizeToolActivity(raw.currentTool, nowMs);
  const lastMessage = clampText(String(raw.lastMessage || raw.summary || ''), 240);
  const steps = Array.isArray(raw.steps) ? raw.steps : [];
  const touchedFiles = Array.isArray(raw.touchedFiles) ? raw.touchedFiles : [];
  const usage = raw.usage && typeof raw.usage === 'object'
    ? {
        inputTokens: finiteNonNegInt(raw.usage.inputTokens, 0),
        cachedInputTokens: finiteNonNegInt(raw.usage.cachedInputTokens, 0),
        outputTokens: finiteNonNegInt(raw.usage.outputTokens, 0),
        totalTokens: finiteNonNegInt(raw.usage.totalTokens, 0)
      }
    : { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const contextWindow = normalizeChildContextWindow(raw.contextWindow);
  const rawSpeed = Number(raw.speedTps);
  const speedTps = Number.isFinite(rawSpeed) && rawSpeed > 0 ? Math.round(rawSpeed * 10) / 10 : null;

  return {
    threadId,
    ...(parentThreadId ? { parentThreadId } : {}),
    nickname,
    ...(role ? { role } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    depth,
    status,
    phase,
    startedAt,
    updatedAt,
    ...(durationMs != null ? { durationMs } : {}),
    ...(currentTool ? { currentTool } : {}),
    ...(lastMessage ? { lastMessage } : {}),
    steps,
    touchedFiles,
    usage,
    ...(contextWindow ? { contextWindow } : {}),
    ...(speedTps != null ? { speedTps } : {})
  };
}

function extractLastMessageFromSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    if (typeof step.text === 'string' && step.text.trim()) return step.text.trim();
    if (typeof step.thinking === 'string' && step.thinking.trim()) return step.thinking.trim();
  }
  return '';
}

function extractActiveToolFromSteps(steps, nowMs) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  for (let i = steps.length - 1; i >= 0; i--) {
    const calls = steps[i]?.toolCalls;
    if (!Array.isArray(calls) || calls.length === 0) continue;
    for (let j = calls.length - 1; j >= 0; j--) {
      const tc = calls[j];
      if (!tc || typeof tc !== 'object') continue;
      if (tc.status === 'running' || tc.ok === undefined) {
        return normalizeToolActivity({
          name: tc.name,
          target: tc.path || tc.args?.command || tc.args?.path || tc.summary || '',
          startedAt: tc.startedAt,
          elapsedMs: tc.durationMs
        }, nowMs);
      }
    }
  }
  return null;
}

/**
 * Builds a strictly bounded live snapshot for parent-agent status inspection.
 * Returns null when no meaningful live detail exists (keeps legacy payloads clean).
 */
export function buildLiveSnapshot(source, {
  nowMs = Date.now(),
  maxMessageChars = 160,
  maxChildren = 6
} = {}) {
  if (!source || typeof source !== 'object') return null;

  const steps = Array.isArray(source.steps) ? source.steps : [];
  const lastMessage = clampText(
    String(source.lastMessage || extractLastMessageFromSteps(steps) || source.summary || ''),
    maxMessageChars
  );
  const currentTool = normalizeToolActivity(source.currentTool, nowMs)
    || extractActiveToolFromSteps(steps, nowMs);

  const rawChildren = Array.isArray(source.children) ? source.children : [];
  const activeChildren = rawChildren
    .slice(0, maxChildren)
    .map(child => normalizeChildWorker(child, nowMs))
    .filter(Boolean)
    .map(child => ({
      threadId: child.threadId,
      nickname: child.nickname,
      ...(child.role ? { role: child.role } : {}),
      status: child.status,
      ...(child.currentTool ? { currentTool: child.currentTool.target ? `${child.currentTool.name}: ${child.currentTool.target}` : child.currentTool.name } : {}),
      ...(child.lastMessage ? { lastMessage: clampText(child.lastMessage, 100) } : {})
    }));

  const rawAlerts = Array.isArray(source.alerts) ? source.alerts : [];
  const lastAlert = source.lastAlert
    ? normalizeWorkerAlert(source.lastAlert, nowMs)
    : (rawAlerts.length > 0 ? normalizeWorkerAlert(rawAlerts[rawAlerts.length - 1], nowMs) : null);

  const pendingInput = normalizePendingInput(source.pendingInput, nowMs);
  const phase = clampText(String(source.phase || ''), 32);

  if (!lastMessage && !currentTool && activeChildren.length === 0 && !lastAlert && !pendingInput) {
    return null;
  }

  return {
    ...(phase ? { phase } : {}),
    ...(lastMessage ? { lastMessage } : {}),
    ...(currentTool ? { currentTool } : {}),
    ...(activeChildren.length > 0 ? { activeChildren } : {}),
    ...(lastAlert ? { lastAlert } : {}),
    ...(pendingInput ? { pendingInput } : {})
  };
}

/**
 * Thin compatibility projection from unified nativeSessionId to legacy backend-specific keys.
 */
export function extractNativeSessionId(source) {
  if (!source || typeof source !== 'object') return '';
  return String(
    source.nativeSessionId
    || source.codexThreadId
    || source.claudeSessionId
    || source.adapterSessionId
    || ''
  ).trim();
}

export function projectLegacyNativeSessionFields(backend, nativeSessionId = '', {
  ephemeral = false,
  includeEmpty = false
} = {}) {
  const cleanId = ephemeral ? '' : String(nativeSessionId || '').trim();
  if (backend === 'codex') {
    return (cleanId || includeEmpty) ? { codexThreadId: cleanId } : {};
  }
  if (backend === 'claude') {
    return (cleanId || includeEmpty) ? { claudeSessionId: cleanId } : {};
  }
  if (backend === 'companion') {
    return (cleanId || includeEmpty) ? { adapterSessionId: cleanId } : {};
  }
  return {};
}

export function projectLegacyBackendFields(backend, {
  nativeSessionId = '',
  codexSource = '',
  adapterId = '',
  adapterModId = '',
  reasoningEffort = '',
  serviceTier = '',
  resumeCommand = '',
  ephemeral = false,
  resumable = true
} = {}) {
  const cleanResume = ephemeral ? '' : String(resumeCommand || '');
  if (backend === 'codex') {
    return {
      codexSource: String(codexSource || ''),
      codexThreadId: String(nativeSessionId || '').trim(),
      reasoningEffort: String(reasoningEffort || ''),
      serviceTier: String(serviceTier || ''),
      ...(ephemeral ? { ephemeral: true, resumable: false } : {}),
      resumeCommand: cleanResume
    };
  }
  if (backend === 'claude') {
    return {
      ...projectLegacyNativeSessionFields('claude', nativeSessionId, { ephemeral, includeEmpty: true }),
      reasoningEffort: String(reasoningEffort || ''),
      ...(ephemeral ? { ephemeral: true, resumable: false } : {}),
      resumeCommand: cleanResume
    };
  }
  if (backend === 'companion') {
    return {
      adapterId: String(adapterId || ''),
      adapterModId: String(adapterModId || ''),
      ...projectLegacyNativeSessionFields('companion', nativeSessionId, { ephemeral, includeEmpty: true }),
      reasoningEffort: String(reasoningEffort || ''),
      ...(ephemeral ? { ephemeral: true, resumable: false } : (resumable === false ? { resumable: false } : {})),
      resumeCommand: cleanResume
    };
  }
  return reasoningEffort ? { reasoningEffort: String(reasoningEffort) } : {};
}
