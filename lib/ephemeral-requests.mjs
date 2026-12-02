import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFile } from './atomic-fs.mjs';
import { parseWorkspaceUri, resolveModelEnumName } from './database.mjs';
import { normalizeUsageSource, resolveRequestSpeed } from './dashboard.mjs';

export const EPHEMERAL_FILE_NAME = 'ephemeral-requests.json';
export const EPHEMERAL_SCHEMA_VERSION = 1;
export const EPHEMERAL_RETENTION_MS = 90 * 86400000;
export const EPHEMERAL_MAX_RECORDS = 5000;
export const EPHEMERAL_MAX_FUTURE_SKEW_MS = 86_400_000;
export const VALID_EPHEMERAL_KINDS = new Set(['commit']);
export const VALID_CAPTURE_SOURCES = new Set(['trajectory', 'rpc', 'console']);

const VALID_STATUSES = new Set(['success', 'error', 'recorded']);
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const CONSOLE_CORRELATION_WINDOW_MS = 20_000;
const CONSOLE_ANCHOR_WINDOW_MS = 5_000;
const CAPTURE_RANK = { console: 1, rpc: 2, trajectory: 3 };

function clampString(value, maxLen, { stripControls = false } = {}) {
  if (typeof value !== 'string') return '';
  const clean = stripControls ? value.replace(CONTROL_CHARS_RE, '') : value;
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
}

function finiteNonNeg(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function nullableFiniteNonNeg(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeEmail(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase().slice(0, 254) : '';
}

function fileStamp(filePath) {
  try {
    const s = statSync(filePath);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

export function ephemeralRequestsPath(dataDir) {
  return join(dataDir, EPHEMERAL_FILE_NAME);
}

function isSyntheticConversationId(conversationId = '') {
  return !conversationId || conversationId.startsWith('commit-console-');
}

function captureRankOf(event) {
  return CAPTURE_RANK[event?.captureSource] || 0;
}

function totalTokensOf(event) {
  return (event?.inputTokens || 0) + (event?.cacheReadTokens || 0) + (event?.outputTokens || 0);
}

export function normalizeEphemeralRequest(raw, { resolveModelEnum = resolveModelEnumName, now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const rawKind = clampString(String(raw.kind || raw.role || 'commit'), 32, { stripControls: true }).trim().toLowerCase();
  if (!VALID_EPHEMERAL_KINDS.has(rawKind)) return null;

  const ts = Number(raw.timestampMs);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const maxTs = now + EPHEMERAL_MAX_FUTURE_SKEW_MS;
  if (ts > maxTs) return null;

  const rawCapture = typeof raw.captureSource === 'string' ? raw.captureSource.trim().toLowerCase() : '';
  const captureSource = VALID_CAPTURE_SOURCES.has(rawCapture) ? rawCapture : 'rpc';

  const rawConv = clampString(String(raw.conversationId || raw.cascadeId || ''), 160, { stripControls: true }).trim();
  const conversationId = rawConv || `commit-console-${Math.floor(ts)}`;

  const rawRequestId = clampString(String(raw.requestId || ''), 160, { stripControls: true }).trim();
  const rawId = clampString(String(raw.id || ''), 160, { stripControls: true }).trim();
  const id = rawId || rawRequestId || `${rawKind}:${conversationId}:${Math.floor(ts)}`;

  let projectName = clampString(String(raw.projectName || ''), 128, { stripControls: true }).trim();
  let projectPath = clampString(String(raw.projectPath || ''), 260, { stripControls: true }).trim();
  if ((!projectName || !projectPath) && typeof raw.workspaceUri === 'string' && raw.workspaceUri.trim()) {
    const parsed = parseWorkspaceUri(raw.workspaceUri.trim());
    if (parsed) {
      if (!projectName) projectName = clampString(parsed.name, 128, { stripControls: true }).trim();
      if (!projectPath) projectPath = clampString(parsed.path, 260, { stripControls: true }).trim();
    }
  }

  const modelEnum = Number.isInteger(Number(raw.modelEnum)) && Number(raw.modelEnum) > 0 ? Number(raw.modelEnum) : null;
  const resolvedEnumName = modelEnum ? resolveModelEnum(modelEnum) : '';
  const model = clampString(String(raw.model || raw.modelName || resolvedEnumName || (modelEnum ? `Model #${modelEnum}` : '')), 128, { stripControls: true }).trim();

  const inputTokens = Math.round(finiteNonNeg(raw.inputTokens, 0));
  const cacheReadTokens = Math.round(finiteNonNeg(raw.cacheReadTokens, 0));
  const outputTokens = Math.round(finiteNonNeg(raw.outputTokens, 0));
  const thinkingTokens = Math.round(finiteNonNeg(raw.thinkingTokens, 0));
  const responseTokens = Math.round(finiteNonNeg(raw.responseTokens, 0));
  const totalIn = inputTokens + cacheReadTokens;
  const cacheHitPercent = totalIn > 0 ? Number((cacheReadTokens / totalIn * 100).toFixed(1)) : null;

  const ttftMs = nullableFiniteNonNeg(raw.ttftMs);
  const streamingMs = nullableFiniteNonNeg(raw.streamingMs);
  const rawDurationMs = nullableFiniteNonNeg(raw.durationMs);
  const speed = resolveRequestSpeed({
    outputTokens,
    ttftMs,
    streamingMs,
    durationMs: rawDurationMs
  });

  const error = clampString(String(raw.error || ''), 512, { stripControls: true }).trim();
  const rawRetryErrors = Array.isArray(raw.retryErrors) ? raw.retryErrors : [];
  const retryErrors = [];
  for (const item of rawRetryErrors) {
    if (typeof item !== 'string' || !item.trim()) continue;
    retryErrors.push(clampString(item, 256, { stripControls: true }).trim());
    if (retryErrors.length >= 8) break;
  }
  const retries = Number.isInteger(Number(raw.retries)) && Number(raw.retries) >= 0
    ? Math.min(Number(raw.retries), 1000)
    : retryErrors.length;

  let status;
  if (error) {
    status = 'error';
  } else if (VALID_STATUSES.has(raw.status)) {
    status = raw.status;
  } else {
    status = outputTokens > 0 ? 'success' : 'recorded';
  }

  const rawCorrelationId = clampString(String(raw.correlationId || ''), 96, { stripControls: true }).trim();
  const rawStartedAt = nullableFiniteNonNeg(raw.startedAtMs);
  const startedAtMs = rawStartedAt != null && rawStartedAt > 0 && rawStartedAt <= maxTs ? rawStartedAt : null;
  const userInformationEqual = typeof raw.userInformationEqual === 'boolean' ? raw.userInformationEqual : undefined;
  const systemPromptEqual = typeof raw.systemPromptEqual === 'boolean' ? raw.systemPromptEqual : undefined;
  const modelEqual = typeof raw.modelEqual === 'boolean' ? raw.modelEqual : undefined;

  const accountEmail = normalizeEmail(raw.accountEmail);

  return {
    id,
    source: normalizeUsageSource(raw.source),
    conversationId,
    projectName,
    projectPath,
    stepIndex: null,
    timestampMs: ts,
    model,
    role: rawKind,
    kind: rawKind,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    cacheHitPercent,
    thinkingTokens,
    responseTokens,
    ttftMs,
    streamingMs,
    durationMs: speed.durationMs,
    tpsDurationMs: speed.tpsDurationMs,
    tps: speed.tps,
    wholeTps: speed.wholeTps,
    tpsMode: speed.tpsMode,
    error,
    status,
    retries,
    retryErrors,
    captureSource,
    ...(rawCorrelationId ? { correlationId: rawCorrelationId } : {}),
    ...(startedAtMs != null ? { startedAtMs } : {}),
    ...(userInformationEqual !== undefined ? { userInformationEqual } : {}),
    ...(systemPromptEqual !== undefined ? { systemPromptEqual } : {}),
    ...(modelEqual !== undefined ? { modelEqual } : {}),
    ...(accountEmail ? { accountEmail } : {})
  };
}

function mergeEphemeralEvent(existing, incoming) {
  const existingRank = captureRankOf(existing);
  const incomingRank = captureRankOf(incoming);
  const existingTokens = totalTokensOf(existing);
  const incomingTokens = totalTokensOf(incoming);
  const preferIncoming =
    incomingRank > existingRank ||
    (incomingRank === existingRank && incomingTokens > existingTokens) ||
    (incomingRank === existingRank && incomingTokens === existingTokens && Boolean(incoming.model) && !existing.model);

  const primary = preferIncoming ? incoming : existing;
  const secondary = preferIncoming ? existing : incoming;

  const model = primary.model || secondary.model || '';
  const inputTokens = primary.inputTokens || secondary.inputTokens || 0;
  const cacheReadTokens = primary.cacheReadTokens || secondary.cacheReadTokens || 0;
  const outputTokens = primary.outputTokens || secondary.outputTokens || 0;
  const thinkingTokens = primary.thinkingTokens || secondary.thinkingTokens || 0;
  const responseTokens = primary.responseTokens || secondary.responseTokens || 0;
  const totalIn = inputTokens + cacheReadTokens;
  const cacheHitPercent = totalIn > 0 ? Number((cacheReadTokens / totalIn * 100).toFixed(1)) : null;

  const ttftMs = primary.ttftMs ?? secondary.ttftMs ?? null;
  const streamingMs = primary.streamingMs ?? secondary.streamingMs ?? null;
  const durationMs = primary.durationMs ?? secondary.durationMs ?? null;
  const speed = resolveRequestSpeed({ outputTokens, ttftMs, streamingMs, durationMs });

  const error = primary.error || secondary.error || '';
  const retryErrors = primary.retryErrors?.length ? primary.retryErrors : (secondary.retryErrors || []);
  const retries = Math.max(primary.retries || 0, secondary.retries || 0, retryErrors.length);

  let status = primary.status;
  if (error) status = 'error';
  else if (outputTokens > 0) status = 'success';
  else if (primary.status === 'success' || secondary.status === 'success') status = 'success';

  const conversationId = !isSyntheticConversationId(primary.conversationId)
    ? primary.conversationId
    : secondary.conversationId;
  const id = !primary.id.startsWith('commit:commit-console-')
    ? primary.id
    : (!secondary.id.startsWith('commit:commit-console-') ? secondary.id : primary.id);
  const projectName = primary.projectName || secondary.projectName || '';
  const projectPath = primary.projectPath || secondary.projectPath || '';
  const accountEmail = primary.accountEmail || secondary.accountEmail || '';
  const correlationId = primary.correlationId || secondary.correlationId || '';
  const startedAtMs = primary.captureSource === 'console'
    ? (primary.startedAtMs ?? secondary.startedAtMs ?? null)
    : (primary.startedAtMs ?? null);
  const userInformationEqual = typeof primary.userInformationEqual === 'boolean'
    ? primary.userInformationEqual
    : (typeof secondary.userInformationEqual === 'boolean' ? secondary.userInformationEqual : undefined);
  const systemPromptEqual = typeof primary.systemPromptEqual === 'boolean'
    ? primary.systemPromptEqual
    : (typeof secondary.systemPromptEqual === 'boolean' ? secondary.systemPromptEqual : undefined);
  const modelEqual = typeof primary.modelEqual === 'boolean'
    ? primary.modelEqual
    : (typeof secondary.modelEqual === 'boolean' ? secondary.modelEqual : undefined);
  const captureSource = captureRankOf(primary) >= captureRankOf(secondary)
    ? primary.captureSource
    : secondary.captureSource;
  const timestampMs = Math.min(primary.timestampMs, secondary.timestampMs);

  return {
    ...primary,
    id,
    conversationId,
    projectName,
    projectPath,
    timestampMs,
    model,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    cacheHitPercent,
    thinkingTokens,
    responseTokens,
    ttftMs,
    streamingMs,
    durationMs: speed.durationMs,
    tpsDurationMs: speed.tpsDurationMs,
    tps: speed.tps,
    wholeTps: speed.wholeTps,
    tpsMode: speed.tpsMode,
    error,
    status,
    retries,
    retryErrors,
    captureSource,
    ...(correlationId ? { correlationId } : {}),
    ...(startedAtMs != null ? { startedAtMs } : {}),
    ...(userInformationEqual !== undefined ? { userInformationEqual } : {}),
    ...(systemPromptEqual !== undefined ? { systemPromptEqual } : {}),
    ...(modelEqual !== undefined ? { modelEqual } : {}),
    ...(accountEmail ? { accountEmail } : {})
  };
}

function sameWorkspace(a, b) {
  if (!a.projectPath || !b.projectPath) return true;
  return a.projectPath.toLowerCase() === b.projectPath.toLowerCase();
}

function sameAccountIfKnown(a, b) {
  if (!a.accountEmail || !b.accountEmail) return true;
  return a.accountEmail.toLowerCase() === b.accountEmail.toLowerCase();
}

function isUpgradeableStub(event) {
  return Boolean(event && event.captureSource !== 'trajectory');
}

function eventWindowAnchors(e) {
  const isConsole = e.captureSource === 'console';
  const hasDuration = e.durationMs != null && e.durationMs >= 0;
  const startMs = e.startedAtMs ?? (isConsole && hasDuration ? e.timestampMs - e.durationMs : (!isConsole ? e.timestampMs : null));
  const endMs = isConsole ? e.timestampMs : (hasDuration ? e.timestampMs + e.durationMs : null);
  return { startMs, endMs };
}

function isCrossSourceConsoleMatch(a, b) {
  const isCrossSource = (a.captureSource === 'console') !== (b.captureSource === 'console');
  if (!isCrossSource) return false;
  if (a.correlationId && b.correlationId) return a.correlationId === b.correlationId;
  const aAnc = eventWindowAnchors(a);
  const bAnc = eventWindowAnchors(b);
  const hasExplicitStart = a.startedAtMs != null || b.startedAtMs != null;
  if (hasExplicitStart && aAnc.startMs != null && bAnc.startMs != null) {
    if (Math.abs(aAnc.startMs - bAnc.startMs) <= CONSOLE_ANCHOR_WINDOW_MS) return true;
    if (aAnc.endMs != null && bAnc.endMs != null) {
      return Math.abs(aAnc.endMs - bAnc.endMs) <= CONSOLE_ANCHOR_WINDOW_MS;
    }
    return false;
  }
  if (aAnc.endMs != null && bAnc.endMs != null) {
    return Math.abs(aAnc.endMs - bAnc.endMs) <= CONSOLE_ANCHOR_WINDOW_MS;
  }
  if (aAnc.startMs != null && bAnc.startMs != null) {
    return Math.abs(aAnc.startMs - bAnc.startMs) <= CONSOLE_CORRELATION_WINDOW_MS;
  }
  return Math.abs(a.timestampMs - b.timestampMs) <= CONSOLE_CORRELATION_WINDOW_MS;
}

function findMatchingIndex(records, incoming) {
  const byId = records.findIndex(r => r.id === incoming.id);
  if (byId >= 0) return byId;

  const incomingStub = isUpgradeableStub(incoming);
  if (incoming.correlationId) {
    const byCorr = records.findIndex(r =>
      r.kind === incoming.kind &&
      r.correlationId === incoming.correlationId &&
      (incomingStub || isUpgradeableStub(r))
    );
    if (byCorr >= 0) return byCorr;
  }

  if (!isSyntheticConversationId(incoming.conversationId)) {
    const byConv = records.findIndex(r =>
      r.kind === incoming.kind &&
      r.conversationId === incoming.conversationId &&
      (incomingStub || isUpgradeableStub(r))
    );
    if (byConv >= 0) return byConv;
  }

  // Correlate console-only fallback with an RPC/trajectory capture from the same request.
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (r.kind !== incoming.kind) continue;
    if (!sameWorkspace(r, incoming)) continue;
    if (!sameAccountIfKnown(r, incoming)) continue;
    if (isCrossSourceConsoleMatch(r, incoming)) {
      return i;
    }
  }
  return -1;
}

export function readEphemeralRequests(dataDir, { now = Date.now(), resolveModelEnum = resolveModelEnumName } = {}) {
  if (!dataDir) return [];
  const path = ephemeralRequestsPath(dataDir);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    const rawList = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray(parsed.records) ? parsed.records : []);
    const cutoff = now - EPHEMERAL_RETENTION_MS;
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
      const normalized = normalizeEphemeralRequest(item, { resolveModelEnum, now });
      if (!normalized || normalized.timestampMs < cutoff || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      out.push(normalized);
    }
    return out.sort((a, b) => b.timestampMs - a.timestampMs).slice(0, EPHEMERAL_MAX_RECORDS);
  } catch {
    return [];
  }
}

export function createEphemeralRequestStore(dataDir, { resolveModelEnum = resolveModelEnumName } = {}) {
  const path = ephemeralRequestsPath(dataDir);
  let loadedStamp = null;
  let records = [];

  function syncFromDisk(now = Date.now()) {
    const stamp = fileStamp(path);
    if (loadedStamp !== null && stamp === loadedStamp) return;
    loadedStamp = stamp;
    records = stamp ? readEphemeralRequests(dataDir, { now, resolveModelEnum }) : [];
  }

  function persist(nextRecords) {
    const payload = JSON.stringify({
      version: EPHEMERAL_SCHEMA_VERSION,
      updatedAtMs: Date.now(),
      records: nextRecords
    });
    atomicWriteFile(path, payload, { mode: 0o600, dirMode: 0o700 });
    loadedStamp = fileStamp(path);
  }

  function list({ now = Date.now() } = {}) {
    syncFromDisk(now);
    const cutoff = now - EPHEMERAL_RETENTION_MS;
    return records.filter(r => r.timestampMs >= cutoff);
  }

  function record(raw, { now = Date.now() } = {}) {
    const normalized = normalizeEphemeralRequest(raw, { resolveModelEnum, now });
    if (!normalized) return { recorded: false, upgraded: false, deduplicated: false, event: null };
    syncFromDisk(now);
    const cutoff = now - EPHEMERAL_RETENTION_MS;
    if (normalized.timestampMs < cutoff) {
      return { recorded: false, upgraded: false, deduplicated: false, event: null };
    }

    const next = records.filter(r => r.timestampMs >= cutoff);
    const matchIdx = findMatchingIndex(next, normalized);
    let upgraded = false;
    let deduplicated = false;
    let finalEvent = normalized;

    if (matchIdx >= 0) {
      const existing = next[matchIdx];
      const merged = mergeEphemeralEvent(existing, normalized);
      finalEvent = merged;
      const changed = JSON.stringify(existing) !== JSON.stringify(merged);
      if (changed) {
        next[matchIdx] = merged;
        upgraded = true;
      } else {
        deduplicated = true;
      }
    } else {
      next.push(normalized);
    }

    next.sort((a, b) => b.timestampMs - a.timestampMs);
    if (next.length > EPHEMERAL_MAX_RECORDS) next.length = EPHEMERAL_MAX_RECORDS;
    records = next;

    if (!deduplicated) {
      try {
        persist(records);
      } catch {
        /* Read-only dataDir keeps in-memory records without throwing. */
      }
    }
    return { recorded: !deduplicated, upgraded, deduplicated, event: finalEvent };
  }

  return { path, list, record };
}
