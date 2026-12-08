// Codex App Server (JSON-RPC over stdio://, "jsonrpc" header omitted per OpenAI spec) execution engine.
// Aligned with https://developers.openai.com/codex/app-server:
// - Handshake: `initialize` (with capabilities.experimentalApi) -> `initialized`
// - Thread/Turn: `thread/start` | `thread/resume` (reading thread.id & thread.sessionId) -> `turn/start` (`effort`) -> `turn/interrupt`
// - Items & Subagents: `collabToolCall` (v2) + `collabAgentToolCall` + `subAgentActivity`, `commandExecution`, `fileChange`, `agentMessage`, `reasoning`
// - Server Requests: `item/tool/requestUserInput` & `tool/requestUserInput`, `item/commandExecution/requestApproval`,
//   `item/fileChange/requestApproval`, `item/permissions/requestApproval` ({ permissions: {} }), `mcpServer/elicitation/request` ({ action: 'decline', content: null })
// - Strict fallback guard: signals `codex-app-server-unsupported` ONLY before turn execution begins.

import { spawn } from 'node:child_process';
import { isAbsolute, relative } from 'node:path';
import { manageWorkerTermination } from './worker-process.mjs';
import {
  normalizeChildWorker,
  normalizePendingInput,
  normalizeToolActivity,
  normalizeWorkerAlert
} from './worker-state.mjs';

const MAX_THINKING_CHARS = 24 * 1024;
const MAX_STEP_TEXT_CHARS = 64 * 1024;
const MAX_TOOL_OUTPUT_PREVIEW_CHARS = 12 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;
const INTERRUPT_GRACE_MS = 500;
const CHILD_SETTLE_GRACE_MS = 15_000;

const unsupportedBinaries = new Set();

export function clearCodexAppServerUnsupportedCache() {
  unsupportedBinaries.clear();
}

export function markCodexAppServerUnsupported(binPath) {
  if (binPath) unsupportedBinaries.add(String(binPath));
}

export function isCodexAppServerKnownUnsupported(binPath) {
  return Boolean(binPath && unsupportedBinaries.has(String(binPath)));
}

function makeCodedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Operation aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function truncateText(value, maxChars) {
  const str = typeof value === 'string' ? value : String(value ?? '');
  return str.length <= maxChars ? str : str.slice(0, maxChars);
}

function normalizeRelPath(cwd, rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  if (!isAbsolute(clean) || !cwd) return clean.replaceAll('\\', '/');
  const rel = relative(cwd, clean).replaceAll('\\', '/');
  return rel && !rel.startsWith('..') ? rel : clean.replaceAll('\\', '/');
}

function mapPermissionToSandbox(permission) {
  if (permission === 'full-access') return 'danger-full-access';
  if (permission === 'workspace-write' || permission === 'workspace-exec') return 'workspace-write';
  return 'read-only';
}

function countDiffLines(diffText) {
  let added = 0;
  let removed = 0;
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

function extractUserInputPrompt(reqId, params = {}, nowMs = Date.now()) {
  const questions = Array.isArray(params.questions) ? params.questions : [];
  const firstQ = questions[0] && typeof questions[0] === 'object' ? questions[0] : null;
  const questionId = String(firstQ?.id || params.questionId || params.itemId || reqId || 'q_1');
  const promptText = String(
    firstQ?.question
    || firstQ?.prompt
    || params.question
    || params.prompt
    || params.message
    || 'Codex 请求补充输入'
  ).trim();
  const rawOpts = Array.isArray(firstQ?.options) ? firstQ.options : (Array.isArray(params.options) ? params.options : []);
  const options = rawOpts
    .map(opt => (typeof opt === 'string' ? opt : String(opt?.label || opt?.value || '')))
    .filter(Boolean);
  const kind = options.length > 0 ? 'select' : 'input';
  const normalized = normalizePendingInput({
    requestId: String(reqId || questionId),
    kind,
    prompt: promptText,
    options,
    createdAt: nowMs
  }, nowMs);
  return {
    questionId,
    autoResolutionMs: Number.isFinite(Number(params.autoResolutionMs)) && Number(params.autoResolutionMs) > 0
      ? Math.floor(Number(params.autoResolutionMs))
      : null,
    pendingInput: normalized
  };
}

function createThreadTracker({
  threadId = '',
  parentThreadId = '',
  nickname = '',
  role = '',
  model = '',
  reasoningEffort = '',
  depth = 0,
  startedAt = Date.now()
} = {}) {
  return {
    threadId,
    parentThreadId,
    nickname,
    role,
    model,
    reasoningEffort,
    depth,
    status: 'running',
    phase: 'starting',
    startedAt,
    updatedAt: startedAt,
    firstOutputAt: null,
    finishedAt: null,
    steps: [],
    itemsById: new Map(),
    touchedMap: new Map(),
    currentTool: null,
    lastMessage: '',
    finalText: '',
    toolCounter: 0,
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
    contextWindow: null
  };
}

function getOrCreateStep(tracker, { startNew = false } = {}) {
  if (startNew || tracker.steps.length === 0) {
    const next = { index: tracker.steps.length + 1, thinking: '', text: '', toolCalls: [] };
    tracker.steps.push(next);
    return next;
  }
  return tracker.steps[tracker.steps.length - 1];
}

function recordTouched(tracker, relPath, added = 0, removed = 0) {
  if (!relPath) return;
  const prev = tracker.touchedMap.get(relPath) || { path: relPath, added: 0, removed: 0 };
  tracker.touchedMap.set(relPath, {
    path: relPath,
    added: prev.added + (Number(added) || 0),
    removed: prev.removed + (Number(removed) || 0)
  });
}

function summarizeTouched(tracker) {
  const touchedFiles = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const entry of tracker.touchedMap.values()) {
    touchedFiles.push({ ...entry });
    totalAdded += entry.added;
    totalRemoved += entry.removed;
  }
  return { touchedFiles, totalAdded, totalRemoved };
}

function snapshotSteps(steps) {
  return steps.map(s => ({
    index: s.index,
    thinking: s.thinking,
    text: s.text,
    toolCalls: s.toolCalls.map(tc => ({ ...tc }))
  }));
}

export async function runCodexAppServer({
  binPath,
  prompt,
  cwd = process.cwd(),
  permission = 'read-only',
  model = '',
  reasoningEffort = '',
  serviceTier = '',
  images = [],
  ephemeral = false,
  sessionId = '',
  timeoutMs = 1_800_000,
  idleTimeoutMs = 900_000,
  signal,
  onStepUpdate,
  onUserInputRequest,
  env = process.env,
  platform = process.platform,
  spawnFn = spawn,
  now = () => Date.now(),
  buildResumeCommand
} = {}) {
  if (typeof binPath !== 'string' || !binPath.trim()) {
    throw makeCodedError('invalid-codex-binary', 'Valid Codex binary path is required');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw makeCodedError('prompt-required', 'Prompt must be a non-empty string');
  }
  if (signal?.aborted) throw createAbortError(signal.reason);

  const cleanBin = binPath.trim();
  const sandbox = mapPermissionToSandbox(permission);
  const winSandboxArgs = platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : [];
  const args = ['app-server', '--listen', 'stdio://', ...winSandboxArgs];

  return await new Promise((resolvePromise, rejectPromise) => {
    const startedAt = now();
    let settled = false;
    let timedOut = false;
    let stalledOut = false;
    let aborted = false;
    let shuttingDown = false;
    let rpcSeq = 0;
    let initReqId = 0;
    let threadReqId = 0;
    let turnReqId = 0;
    let interruptReqId = 0;
    let rootThreadId = typeof sessionId === 'string' ? sessionId.trim() : '';
    let sessionTreeId = rootThreadId;
    let activeTurnId = '';
    let handshakeComplete = false;
    let turnExecutionStarted = false;
    let rootTurnCompleted = false;
    let turnFailedError = '';
    let unsupportedDetected = false;
    let pendingInputState = null;
    let stdoutBuf = '';
    let stderrText = '';
    let timer = null;
    let idleTimer = null;
    let interruptTimer = null;
    let childSettleTimer = null;
    let termination = null;
    const alerts = [];

    const rootTracker = createThreadTracker({ threadId: rootThreadId, depth: 0, startedAt });
    const childrenMap = new Map();

    const recordAlert = (level, code, message) => {
      const normalized = normalizeWorkerAlert({ level, code, message, at: now() }, now());
      if (normalized) {
        alerts.push(normalized);
        if (alerts.length > 20) alerts.shift();
      }
    };

    const extractAgentDisplayName = (obj = {}) => {
      if (!obj || typeof obj !== 'object') return '';
      const direct = obj.agentNickname || obj.agent_nickname || obj.nickname || obj.taskName || obj.task_name || '';
      if (typeof direct === 'string' && direct.trim()) return direct.trim();
      const rawPath = obj.agentPath || obj.agent_path || '';
      if (typeof rawPath === 'string' && rawPath.trim()) {
        const cleaned = rawPath.trim().replace(/^\/?root\/+/i, '').replace(/^\/+/, '');
        if (cleaned) return cleaned;
      }
      const fallbackName = obj.name || '';
      return typeof fallbackName === 'string' ? fallbackName.trim() : '';
    };

    const isTerminalChildStatus = st => ['completed', 'failed', 'timeout', 'aborted'].includes(String(st || '').toLowerCase());

    const ensureChildTracker = (childThreadId, meta = {}) => {
      const tid = String(childThreadId || '').trim();
      if (!tid || tid === rootThreadId) return null;
      const resolvedNick = extractAgentDisplayName(meta);
      const resolvedModel = typeof meta.model === 'string' ? meta.model.trim() : '';
      const resolvedEffort = typeof (meta.reasoningEffort ?? meta.reasoning_effort ?? meta.effort) === 'string'
        ? String(meta.reasoningEffort ?? meta.reasoning_effort ?? meta.effort).trim()
        : '';
      let child = childrenMap.get(tid);
      if (!child) {
        child = createThreadTracker({
          threadId: tid,
          parentThreadId: meta.parentThreadId || rootThreadId,
          nickname: resolvedNick || `agent-${childrenMap.size + 1}`,
          role: meta.role || meta.agentRole || '',
          model: resolvedModel,
          reasoningEffort: resolvedEffort,
          depth: Number(meta.depth) || 1,
          startedAt: now()
        });
        if (meta.status) {
          child.status = String(meta.status);
          if (isTerminalChildStatus(child.status)) child.finishedAt ??= now();
        }
        childrenMap.set(tid, child);
      } else {
        if (resolvedNick) child.nickname = resolvedNick;
        if (meta.role || meta.agentRole) child.role = String(meta.role || meta.agentRole);
        if (resolvedModel) child.model = resolvedModel;
        if (resolvedEffort) child.reasoningEffort = resolvedEffort;
        if (meta.parentThreadId) child.parentThreadId = String(meta.parentThreadId);
        if (meta.status) {
          child.status = String(meta.status);
          if (isTerminalChildStatus(child.status)) child.finishedAt ??= now();
          else child.finishedAt = null;
        }
        child.updatedAt = now();
      }
      return child;
    };

    const resolveTrackerForThread = tid => {
      const cleanTid = String(tid || '').trim();
      if (!cleanTid || cleanTid === rootThreadId) return rootTracker;
      return ensureChildTracker(cleanTid);
    };

    const computeTrackerSpeedTps = (tracker, endMs = now()) => {
      const outTok = tracker?.usage?.outputTokens || 0;
      if (!(outTok > 0)) return null;
      const spanMs = tracker.firstOutputAt
        ? Math.max(1, endMs - tracker.firstOutputAt)
        : Math.max(0, endMs - (tracker.startedAt || startedAt));
      if (!(spanMs > 0)) return null;
      return Math.round((outTok / (spanMs / 1000)) * 10) / 10;
    };

    const buildChildrenSnapshot = () => {
      const nowMs = now();
      const out = [];
      for (const child of childrenMap.values()) {
        const touch = summarizeTouched(child);
        const childEndMs = isTerminalChildStatus(child.status)
          ? (child.finishedAt || child.updatedAt || nowMs)
          : nowMs;
        const childDurationMs = Math.max(0, childEndMs - (child.startedAt || startedAt));
        const childSpeedTps = computeTrackerSpeedTps(child, childEndMs);
        const normalized = normalizeChildWorker({
          threadId: child.threadId,
          parentThreadId: child.parentThreadId,
          nickname: child.nickname,
          role: child.role,
          ...(child.model ? { model: child.model } : {}),
          ...(child.reasoningEffort ? { reasoningEffort: child.reasoningEffort } : {}),
          depth: child.depth,
          status: child.status,
          phase: child.phase,
          startedAt: child.startedAt,
          updatedAt: child.updatedAt,
          durationMs: childDurationMs,
          currentTool: child.currentTool,
          lastMessage: child.lastMessage || child.finalText,
          steps: snapshotSteps(child.steps),
          touchedFiles: touch.touchedFiles,
          usage: child.usage,
          contextWindow: child.contextWindow ? { ...child.contextWindow } : null,
          speedTps: childSpeedTps
        }, nowMs);
        if (normalized) out.push(normalized);
      }
      return out;
    };

    const hasRunningChildren = () => {
      for (const child of childrenMap.values()) {
        if (child.status === 'running' || child.status === 'starting') return true;
      }
      return false;
    };

    const computeSpeedTps = durationMs => {
      const outTok = rootTracker.usage.outputTokens;
      if (!(outTok > 0)) return null;
      const spanMs = rootTracker.firstOutputAt ? Math.max(1, now() - rootTracker.firstOutputAt) : durationMs;
      if (!(spanMs > 0)) return null;
      return Math.round((outTok / (spanMs / 1000)) * 10) / 10;
    };

    const humanizeProgressEvent = eventType => {
      const m = String(eventType || '');
      if (m === 'item/agentMessage/delta') return 'answering';
      if (m.startsWith('item/reasoning/')) return 'thinking';
      if (m === 'item/commandExecution/outputDelta') return 'running_command';
      if (m === 'thread/tokenUsage/updated') return 'updating_usage';
      if (m === 'item/started' || m === 'item/completed') {
        if (rootTracker.currentTool?.name) {
          return rootTracker.currentTool.target
            ? `${rootTracker.currentTool.name}: ${rootTracker.currentTool.target}`
            : rootTracker.currentTool.name;
        }
        return rootTracker.phase || 'running';
      }
      if (m === 'request_user_input') return 'waiting_input';
      if (m === 'user_input_resolved') return 'resuming';
      return m;
    };

    const summarizeTreeTouched = () => {
      const merged = new Map();
      const mergeMap = src => {
        for (const entry of src.values()) {
          const prev = merged.get(entry.path) || { path: entry.path, added: 0, removed: 0 };
          merged.set(entry.path, {
            path: entry.path,
            added: prev.added + (Number(entry.added) || 0),
            removed: prev.removed + (Number(entry.removed) || 0)
          });
        }
      };
      mergeMap(rootTracker.touchedMap);
      for (const child of childrenMap.values()) {
        mergeMap(child.touchedMap);
      }
      const touchedFiles = [];
      let totalAdded = 0;
      let totalRemoved = 0;
      for (const entry of merged.values()) {
        touchedFiles.push({ ...entry });
        totalAdded += entry.added;
        totalRemoved += entry.removed;
      }
      return { touchedFiles, totalAdded, totalRemoved };
    };

    const emitUpdate = eventType => {
      if (typeof onStepUpdate !== 'function') return;
      const touch = summarizeTreeTouched();
      const durationMs = Math.max(0, now() - startedAt);
      const effectiveThreadId = sessionTreeId || rootThreadId;
      const resumeCommand = (!ephemeral && effectiveThreadId && typeof buildResumeCommand === 'function')
        ? buildResumeCommand(effectiveThreadId)
        : '';
      const lastMessage = rootTracker.lastMessage || rootTracker.finalText;
      try {
        onStepUpdate({
          eventType: humanizeProgressEvent(eventType),
          threadId: effectiveThreadId,
          resumeCommand,
          status: pendingInputState ? 'needs_input' : rootTracker.status,
          phase: pendingInputState ? 'needs_input' : rootTracker.phase,
          steps: snapshotSteps(rootTracker.steps),
          children: buildChildrenSnapshot(),
          alerts: alerts.map(a => ({ ...a })),
          lastMessage,
          currentTool: rootTracker.currentTool ? normalizeToolActivity(rootTracker.currentTool, now()) : null,
          pendingInput: pendingInputState,
          finalText: rootTracker.finalText,
          usage: { ...rootTracker.usage },
          lastInputTokens: rootTracker.usage.inputTokens,
          lastCachedTokens: rootTracker.usage.cachedInputTokens,
          contextWindow: rootTracker.contextWindow?.maxTokens || null,
          codexContextWindow: rootTracker.contextWindow ? { ...rootTracker.contextWindow } : null,
          speedTps: computeSpeedTps(durationMs),
          touchedFiles: touch.touchedFiles,
          totalAdded: touch.totalAdded,
          totalRemoved: touch.totalRemoved,
          durationMs
        });
      } catch {}
    };

    let childProc;
    // OpenAI App Server wire protocol omits `"jsonrpc": "2.0"` header on outgoing JSONL records.
    const safeWrite = obj => {
      try {
        if (childProc?.stdin && !childProc.stdin.destroyed && childProc.stdin.writable) {
          childProc.stdin.write(JSON.stringify(obj) + '\n');
        }
      } catch {}
    };

    const beginGracefulShutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (childSettleTimer) { clearTimeout(childSettleTimer); childSettleTimer = null; }
      try { childProc?.stdin?.end(); } catch {}
      setTimeout(() => {
        if (!settled) termination?.terminate();
      }, 300).unref?.();
    };

    const maybeFinishAfterRootTurn = () => {
      if (!rootTurnCompleted || shuttingDown) return;
      if (!hasRunningChildren()) {
        beginGracefulShutdown();
        return;
      }
      if (!childSettleTimer) {
        childSettleTimer = setTimeout(() => {
          childSettleTimer = null;
          beginGracefulShutdown();
        }, CHILD_SETTLE_GRACE_MS);
        childSettleTimer.unref?.();
      }
    };

    const resetIdleTimer = () => {
      if (!(Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) || settled || timedOut || aborted || stalledOut) return;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0 && idleTimeoutMs >= timeoutMs) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (timedOut || aborted || settled || pendingInputState) return;
        stalledOut = true;
        termination?.terminate();
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const applyCollabItem = (tracker, item, completed = false) => {
      const toolName = String(item.tool || item.operation || 'collab_agent');
      // Support both v2 singular fields (`newThreadId`, `receiverThreadId`, `agentStatus`) and array/map shapes
      const pluralIds = Array.isArray(item.receiverThreadIds)
        ? item.receiverThreadIds
        : (Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : []);
      const singularIds = [item.newThreadId, item.new_thread_id, item.receiverThreadId, item.receiver_thread_id]
        .filter(v => typeof v === 'string' && v.trim())
        .map(v => v.trim());
      const receiverIds = [...new Set([...singularIds, ...pluralIds.map(String).filter(Boolean)])];

      const agentsStates = (item.agentsStates && typeof item.agentsStates === 'object')
        ? item.agentsStates
        : ((item.agents_states && typeof item.agents_states === 'object') ? item.agents_states : {});
      const v2Status = typeof item.agentStatus === 'string'
        ? item.agentStatus.toLowerCase()
        : (typeof item.agent_status === 'string' ? item.agent_status.toLowerCase() : '');

      const entries = Object.entries(agentsStates);
      receiverIds.forEach((cid, idx) => {
        const entry = entries[idx];
        const nickname = entry ? entry[0] : (item.agentNickname || item.nickname || '');
        const stObj = entry && entry[1] && typeof entry[1] === 'object' ? entry[1] : null;
        const mappedStatus = stObj?.status
          ? String(stObj.status).toLowerCase()
          : (v2Status || undefined);
        const child = ensureChildTracker(cid, {
          parentThreadId: item.senderThreadId || tracker.threadId || rootThreadId,
          nickname: nickname || undefined,
          role: item.agentRole || item.role || undefined,
          model: item.model || undefined,
          reasoningEffort: item.reasoningEffort || item.reasoning_effort || undefined,
          status: mappedStatus
        });
        if (child && stObj?.message) {
          child.lastMessage = truncateText(String(stObj.message), 240);
        }
        if (child && item.prompt && !child.lastMessage) {
          child.lastMessage = truncateText(String(item.prompt), 240);
        }
      });

      const id = String(item.id || `codex_collab_${++tracker.toolCounter}`);
      let existing = tracker.itemsById.get(id);
      const isSpawnAction = /spawn/i.test(toolName) || Boolean(item.newThreadId || item.new_thread_id);
      const summaryNames = entries.map(([name]) => name).filter(Boolean).join(', ')
        || receiverIds.map(x => {
          const c = childrenMap.get(String(x));
          return c?.nickname || String(x).slice(0, 10);
        }).join(', ');
      const ok = item.status !== 'failed';

      if (!existing) {
        const prev = tracker.steps[tracker.steps.length - 1];
        const step = getOrCreateStep(tracker, { startNew: Boolean(prev && prev.text) });
        existing = {
          id,
          name: toolName,
          kind: isSpawnAction ? 'subagent_dispatch' : 'tool',
          childThreadIds: receiverIds.map(String),
          args: {
            tool: toolName,
            ...(item.prompt ? { prompt: truncateText(String(item.prompt), 500) } : {}),
            ...(receiverIds.length ? { receiverThreadIds: receiverIds.map(String) } : {})
          },
          status: completed ? (ok ? 'completed' : 'failed') : 'running',
          ok: completed ? ok : undefined,
          summary: summaryNames ? `${toolName}: ${summaryNames}` : toolName,
          output: '',
          path: '',
          added: 0,
          removed: 0,
          startedAt: now(),
          durationMs: 0
        };
        step.toolCalls.push(existing);
        tracker.itemsById.set(id, existing);
      } else {
        if (receiverIds.length) {
          existing.childThreadIds = [...new Set([...(existing.childThreadIds || []), ...receiverIds.map(String)])];
        }
        if (summaryNames) existing.summary = `${toolName}: ${summaryNames}`;
        if (completed) {
          existing.status = ok ? 'completed' : 'failed';
          existing.ok = ok;
          existing.durationMs = Math.max(0, now() - (existing.startedAt || now()));
        }
      }

      const isWaitWhileChildrenActive = /^wait/i.test(toolName) && hasRunningChildren();
      if (!completed && !isWaitWhileChildrenActive) {
        tracker.currentTool = { name: toolName, target: summaryNames, startedAt: existing.startedAt };
        tracker.phase = 'tool';
      } else if (tracker.currentTool?.name === toolName || isWaitWhileChildrenActive) {
        if (tracker.currentTool?.name === toolName) tracker.currentTool = null;
      }
    };

    const handleServerRequest = msg => {
      const method = String(msg.method || '');
      if (method === 'item/tool/requestUserInput' || method === 'tool/requestUserInput') {
        const extracted = extractUserInputPrompt(msg.id, msg.params || {}, now());
        if (typeof onUserInputRequest === 'function' && extracted.pendingInput) {
          pendingInputState = extracted.pendingInput;
          emitUpdate('request_user_input');
          Promise.resolve(onUserInputRequest({
            id: msg.id,
            questionId: extracted.questionId,
            autoResolutionMs: extracted.autoResolutionMs,
            pendingInput: extracted.pendingInput,
            params: msg.params || {}
          }))
            .then(res => {
              pendingInputState = null;
              resetIdleTimer();
              let payload = { answers: {} };
              if (res && typeof res === 'object' && res.answers) {
                payload = res;
              } else if (res && typeof res === 'object' && typeof res.answer === 'string' && res.answer) {
                payload = { answers: { [extracted.questionId]: { answers: [res.answer] } } };
              } else if (typeof res === 'string' && res) {
                payload = { answers: { [extracted.questionId]: { answers: [res] } } };
              }
              safeWrite({ id: msg.id, result: payload });
              emitUpdate('user_input_resolved');
            })
            .catch(() => {
              pendingInputState = null;
              resetIdleTimer();
              safeWrite({ id: msg.id, result: { answers: {} } });
              emitUpdate('user_input_resolved');
            });
          return;
        }
        recordAlert('warn', 'user_input_declined', 'Codex 请求用户输入，当前无头模式已自动返回空应答');
        safeWrite({ id: msg.id, result: { answers: {} } });
        emitUpdate('request_user_input');
        return;
      }
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        recordAlert('warn', 'approval_declined', `已自动拒绝无头审批请求：${method}`);
        safeWrite({ id: msg.id, result: { decision: 'decline' } });
        emitUpdate('approval_declined');
        return;
      }
      if (method === 'item/permissions/requestApproval') {
        recordAlert('warn', 'permissions_declined', '已自动拒绝额外权限申请（遵循沙盒上限）');
        safeWrite({ id: msg.id, result: { permissions: {} } });
        emitUpdate('permissions_declined');
        return;
      }
      if (method === 'mcpServer/elicitation/request') {
        recordAlert('warn', 'elicitation_declined', '已自动拒绝下游 MCP Elicitation 弹窗请求');
        safeWrite({ id: msg.id, result: { action: 'decline', content: null } });
        emitUpdate('elicitation_declined');
        return;
      }
      safeWrite({ id: msg.id, result: { decision: 'decline' } });
    };

    const handleNotification = msg => {
      const method = String(msg.method || '');
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

      if (method === 'configWarning') {
        return;
      }
      if (method === 'warning') {
        const warnText = String(params.message || params.summary || '').trim();
        if (warnText && !/suppress_unstable_features_warning|Under-development features enabled|unrecognized configuration settings/i.test(warnText)) {
          recordAlert('warn', method, warnText);
          emitUpdate(method);
        }
        return;
      }

      if (method === 'serverRequest/resolved') {
        if (pendingInputState) {
          pendingInputState = null;
          emitUpdate(method);
        }
        return;
      }

      if (method === 'thread/started') {
        const startedTid = String(params.thread?.id || '');
        if (startedTid && !rootThreadId) {
          rootThreadId = startedTid;
          rootTracker.threadId = rootThreadId;
          if (typeof params.thread?.model === 'string' && params.thread.model.trim()) {
            rootTracker.model = params.thread.model.trim();
          }
          const rootEff = params.thread?.reasoningEffort ?? params.thread?.reasoning_effort;
          if (typeof rootEff === 'string' && rootEff.trim()) {
            rootTracker.reasoningEffort = rootEff.trim();
          }
        } else if (startedTid && startedTid !== rootThreadId) {
          const nick = extractAgentDisplayName(params.thread || {});
          ensureChildTracker(startedTid, {
            parentThreadId: params.thread?.parentThreadId || params.thread?.parent_thread_id || rootThreadId,
            ...(nick ? { nickname: nick } : {}),
            role: params.thread?.agentRole || params.thread?.agent_role || '',
            model: params.thread?.model || '',
            reasoningEffort: params.thread?.reasoningEffort || params.thread?.reasoning_effort || ''
          });
        }
        if (params.thread?.sessionId && !sessionTreeId) {
          sessionTreeId = String(params.thread.sessionId);
        }
        return;
      }

      if (method === 'turn/started') {
        turnExecutionStarted = true;
        if (params.turn?.id && (!params.threadId || params.threadId === rootThreadId)) {
          activeTurnId = String(params.turn.id);
        }
        return;
      }

      const tid = params.threadId || params.thread_id || params.item?.threadId || rootThreadId;
      const tracker = resolveTrackerForThread(tid);
      if (!tracker) return;
      tracker.updatedAt = now();

      if (method === 'model/rerouted') {
        const toModel = typeof (params.toModel ?? params.to_model) === 'string'
          ? String(params.toModel ?? params.to_model).trim()
          : '';
        if (toModel) {
          tracker.model = toModel;
          emitUpdate(method);
        }
        return;
      }

      if (method === 'thread/status/changed') {
        const stType = String(params.status?.type || '').toLowerCase();
        if (stType === 'systemerror' && tracker !== rootTracker) {
          tracker.status = 'failed';
          tracker.phase = 'failed';
          tracker.finishedAt ??= now();
          emitUpdate(method);
        }
        return;
      }

      if (method === 'item/agentMessage/delta') {
        turnExecutionStarted = true;
        const delta = typeof params.delta === 'string' ? params.delta : (typeof params.text === 'string' ? params.text : '');
        if (!delta) return;
        tracker.firstOutputAt ??= now();
        const prev = tracker.steps[tracker.steps.length - 1];
        const step = getOrCreateStep(tracker, { startNew: Boolean(prev && prev.toolCalls.length > 0 && !prev.text) });
        step.text = truncateText((step.text || '') + delta, MAX_STEP_TEXT_CHARS);
        tracker.finalText = step.text;
        tracker.lastMessage = truncateText(step.text, 240);
        tracker.phase = 'answering';
        emitUpdate(method);
        return;
      }

      if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
        turnExecutionStarted = true;
        const delta = typeof params.delta === 'string' ? params.delta : (typeof params.text === 'string' ? params.text : '');
        if (!delta) return;
        tracker.firstOutputAt ??= now();
        const prev = tracker.steps[tracker.steps.length - 1];
        const step = getOrCreateStep(tracker, { startNew: Boolean(prev && (prev.toolCalls.length > 0 || prev.text)) });
        step.thinking = truncateText((step.thinking || '') + delta, MAX_THINKING_CHARS);
        tracker.phase = 'thinking';
        emitUpdate(method);
        return;
      }

      if (method === 'item/commandExecution/outputDelta') {
        turnExecutionStarted = true;
        const itemId = String(params.itemId || params.id || '');
        const delta = typeof params.delta === 'string' ? params.delta : '';
        const existing = itemId ? tracker.itemsById.get(itemId) : null;
        if (existing && delta) {
          existing.output = truncateText((existing.output || '') + delta, MAX_TOOL_OUTPUT_PREVIEW_CHARS);
          emitUpdate(method);
        }
        return;
      }

      if (method === 'thread/tokenUsage/updated') {
        const raw = params.tokenUsage || params.usage || params;
        const totalRaw = (raw?.total && typeof raw.total === 'object') ? raw.total : raw;
        const lastRaw = (raw?.last && typeof raw.last === 'object') ? raw.last : raw;
        const inputTokens = Math.max(0, Number(totalRaw.inputTokens ?? totalRaw.input_tokens ?? raw.inputTokens ?? raw.input_tokens ?? 0) || 0);
        const cachedInputTokens = Math.max(0, Number(totalRaw.cachedInputTokens ?? totalRaw.cached_input_tokens ?? raw.cachedInputTokens ?? raw.cached_input_tokens ?? 0) || 0);
        const outputTokens = Math.max(0, Number(totalRaw.outputTokens ?? totalRaw.output_tokens ?? raw.outputTokens ?? raw.output_tokens ?? 0) || 0);
        const totalTokens = Math.max(inputTokens + outputTokens, Number(totalRaw.totalTokens ?? totalRaw.total_tokens ?? raw.totalTokens ?? raw.total_tokens ?? 0) || 0);
        tracker.usage = { inputTokens, cachedInputTokens, outputTokens, totalTokens };
        const maxTokens = Number(raw.modelContextWindow ?? raw.contextWindow ?? raw.maxTokens ?? totalRaw.modelContextWindow ?? 0);
        const lastInputTokens = Math.max(0, Number(lastRaw.inputTokens ?? lastRaw.input_tokens ?? raw.lastInputTokens ?? inputTokens) || 0);
        const lastCachedTokens = Math.max(0, Number(lastRaw.cachedInputTokens ?? lastRaw.cached_input_tokens ?? cachedInputTokens) || 0);
        if (maxTokens > 0) {
          const usedTokens = lastInputTokens || inputTokens;
          const usedCached = Math.min(usedTokens, lastCachedTokens);
          tracker.contextWindow = {
            usedTokens,
            cachedTokens: usedCached,
            newInputTokens: Math.max(0, usedTokens - usedCached),
            maxTokens,
            usedPercent: Math.min(100, Math.round((usedTokens / maxTokens) * 1000) / 10),
            cacheHitPercent: usedTokens > 0 ? Math.min(100, Math.round((usedCached / usedTokens) * 1000) / 10) : 0
          };
        }
        emitUpdate(method);
        return;
      }

      if (method === 'item/started' || method === 'item/completed') {
        turnExecutionStarted = true;
        const completed = method === 'item/completed';
        const item = params.item && typeof params.item === 'object' ? params.item : params;
        const itemType = String(item.type || '');

        if (itemType === 'subAgentActivity' || itemType === 'sub_agent_activity') {
          const cid = item.agentThreadId || item.agent_thread_id || item.threadId || '';
          const kind = String(item.kind || '').toLowerCase();
          const child = ensureChildTracker(cid, {
            parentThreadId: tracker.threadId || rootThreadId,
            nickname: extractAgentDisplayName(item),
            role: item.agentRole || item.agent_role || item.role || '',
            model: item.model || '',
            reasoningEffort: item.reasoningEffort || item.reasoning_effort || '',
            status: kind === 'completed' ? 'completed' : (kind === 'failed' ? 'failed' : 'running')
          });
          if (child) {
            child.phase = kind === 'completed' ? 'completed' : (kind === 'failed' ? 'failed' : 'running');
            if (item.message) child.lastMessage = truncateText(String(item.message), 240);
          }
          emitUpdate(method);
          if (kind === 'completed' || kind === 'failed') maybeFinishAfterRootTurn();
          return;
        }

        if (itemType === 'collabToolCall' || itemType === 'collabAgentToolCall' || itemType === 'collab_tool_call') {
          applyCollabItem(tracker, item, completed);
          emitUpdate(method);
          return;
        }

        if (itemType === 'commandExecution' || itemType === 'command_execution') {
          const id = String(item.id || `codex_cmd_${++tracker.toolCounter}`);
          const cmd = String(item.command || item.cmd || '');
          let existing = tracker.itemsById.get(id);
          if (!existing) {
            const prev = tracker.steps[tracker.steps.length - 1];
            const step = getOrCreateStep(tracker, { startNew: Boolean(prev && prev.text) });
            existing = {
              id,
              name: 'run_command',
              args: { command: truncateText(cmd, 4096) },
              status: completed ? 'completed' : 'running',
              ok: completed ? (item.status !== 'failed' && (item.exitCode ?? item.exit_code ?? 0) === 0) : undefined,
              summary: truncateText(cmd, 120) || 'run_command',
              output: truncateText(item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? '', MAX_TOOL_OUTPUT_PREVIEW_CHARS),
              path: '',
              added: 0,
              removed: 0,
              startedAt: now(),
              durationMs: Math.max(0, Number(item.durationMs ?? item.duration_ms ?? 0) || 0)
            };
            step.toolCalls.push(existing);
            tracker.itemsById.set(id, existing);
          } else if (completed) {
            const exitCode = Number.isInteger(item.exitCode)
              ? item.exitCode
              : (Number.isInteger(item.exit_code) ? item.exit_code : (item.status === 'failed' ? 1 : 0));
            const ok = item.status !== 'failed' && exitCode === 0;
            const durationMs = Math.max(0, Number(item.durationMs ?? item.duration_ms ?? (now() - (existing.startedAt || now()))) || 0);
            existing.status = ok ? 'completed' : 'failed';
            existing.ok = ok;
            existing.durationMs = durationMs;
            existing.summary = `exit ${exitCode} (${durationMs}ms)`;
            const finalOut = item.aggregatedOutput ?? item.aggregated_output ?? item.output;
            if (typeof finalOut === 'string' && finalOut) {
              existing.output = truncateText(finalOut, MAX_TOOL_OUTPUT_PREVIEW_CHARS);
            }
          }
          if (!completed) {
            tracker.currentTool = { name: 'run_command', target: cmd, startedAt: existing.startedAt };
            tracker.phase = 'tool';
          } else if (tracker.currentTool?.name === 'run_command') {
            tracker.currentTool = null;
          }
          emitUpdate(method);
          return;
        }

        if (itemType === 'fileChange' || itemType === 'file_change') {
          if (!completed) {
            tracker.currentTool = { name: 'apply_patch', target: String(item.path || ''), startedAt: now() };
            tracker.phase = 'tool';
            emitUpdate(method);
            return;
          }
          const changes = Array.isArray(item.changes) && item.changes.length > 0
            ? item.changes
            : (item.path ? [item] : []);
          const prev = tracker.steps[tracker.steps.length - 1];
          const step = getOrCreateStep(tracker, { startNew: Boolean(prev && prev.text) });
          const ok = item.status !== 'failed';
          for (const ch of changes) {
            if (!ch || typeof ch !== 'object') continue;
            const relPath = normalizeRelPath(cwd, ch.path || '');
            const diffText = String(ch.diff || item.diff || '');
            const counted = countDiffLines(diffText);
            const added = Number.isFinite(Number(ch.added)) ? Math.max(0, Math.floor(Number(ch.added))) : counted.added;
            const removed = Number.isFinite(Number(ch.removed)) ? Math.max(0, Math.floor(Number(ch.removed))) : counted.removed;
            step.toolCalls.push({
              id: String(ch.id || item.id || `codex_patch_${++tracker.toolCounter}`),
              name: 'apply_patch',
              args: { path: relPath },
              path: relPath,
              added,
              removed,
              status: ok ? 'completed' : 'failed',
              ok,
              summary: `${relPath || 'file'} (+${added} -${removed})`,
              output: truncateText(diffText, MAX_TOOL_OUTPUT_PREVIEW_CHARS),
              durationMs: Math.max(0, Number(item.durationMs ?? item.duration_ms ?? 0) || 0)
            });
            recordTouched(tracker, relPath, added, removed);
          }
          tracker.currentTool = null;
          tracker.phase = 'tool';
          emitUpdate(method);
          return;
        }

        if (itemType === 'agentMessage' || itemType === 'agent_message') {
          const text = typeof item.text === 'string'
            ? item.text
            : (Array.isArray(item.content) ? item.content.map(c => c?.text || '').join('') : '');
          if (text) {
            tracker.firstOutputAt ??= now();
            tracker.finalText = text;
            tracker.lastMessage = truncateText(text, 240);
            const prev = tracker.steps[tracker.steps.length - 1];
            const step = getOrCreateStep(tracker, { startNew: Boolean(prev && prev.text && prev.text !== text) });
            step.text = truncateText(text, MAX_STEP_TEXT_CHARS);
          }
          emitUpdate(method);
          return;
        }

        if (itemType === 'reasoning') {
          const summaryArr = Array.isArray(item.summary)
            ? item.summary.map(s => (typeof s === 'string' ? s : (s?.text || ''))).filter(Boolean).join('\n')
            : '';
          const text = typeof item.text === 'string' && item.text ? item.text : summaryArr;
          if (text) {
            const prev = tracker.steps[tracker.steps.length - 1];
            const step = getOrCreateStep(tracker, { startNew: Boolean(prev && (prev.toolCalls.length > 0 || prev.text)) });
            if (!step.thinking.includes(text)) {
              step.thinking = truncateText(step.thinking ? `${step.thinking}\n\n${text}` : text, MAX_THINKING_CHARS);
            }
          }
          tracker.phase = 'thinking';
          emitUpdate(method);
          return;
        }
      }

      if (method === 'turn/completed') {
        pendingInputState = null;
        const turnStatus = String(params.turn?.status || params.status || 'completed').toLowerCase();
        if (tracker === rootTracker) {
          if (turnStatus === 'failed') {
            turnFailedError = String(params.turn?.error?.message || params.error?.message || 'Codex turn failed');
            rootTracker.status = 'failed';
            rootTracker.phase = 'failed';
          } else {
            rootTracker.status = 'completed';
            rootTracker.phase = 'completed';
          }
          rootTracker.currentTool = null;
          rootTurnCompleted = true;
          emitUpdate(method);
          maybeFinishAfterRootTurn();
        } else {
          tracker.status = turnStatus === 'failed' ? 'failed' : 'completed';
          tracker.phase = tracker.status;
          tracker.finishedAt ??= now();
          tracker.currentTool = null;
          emitUpdate(method);
          maybeFinishAfterRootTurn();
        }
      }
    };

    const handleLine = rawLine => {
      const line = rawLine.trim();
      if (!line) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      // Server-initiated RPC request (has both id and method)
      if (msg.id !== undefined && typeof msg.method === 'string') {
        handleServerRequest(msg);
        return;
      }

      // Response to our RPC calls
      if (msg.id !== undefined && msg.method === undefined) {
        if (msg.error) {
          const code = Number(msg.error.code);
          const errMsg = String(msg.error.message || 'Codex app-server RPC error');
          // Strict fallback guard: ONLY fall back to legacy `codex exec` if turn execution hasn't started yet!
          if (!turnExecutionStarted && (code === -32601 || /method not found|unknown method/i.test(errMsg))) {
            unsupportedDetected = true;
            unsupportedBinaries.add(cleanBin);
            beginGracefulShutdown();
            return;
          }
          if (msg.id === interruptReqId) {
            beginGracefulShutdown();
            return;
          }
          turnFailedError = errMsg;
          rootTracker.phase = 'failed';
          beginGracefulShutdown();
          return;
        }

        if (msg.id === initReqId) {
          handshakeComplete = true;
          // Official OpenAI App Server spec: notification method is `initialized` (no `notifications/` prefix)
          safeWrite({ method: 'initialized', params: {} });
          threadReqId = ++rpcSeq;
          if (rootThreadId) {
            safeWrite({
              id: threadReqId,
              method: 'thread/resume',
              params: {
                threadId: rootThreadId,
                excludeTurns: true,
                cwd,
                sandbox,
                approvalPolicy: 'never',
                ...(model ? { model } : {}),
                ...(serviceTier ? { serviceTier } : {})
              }
            });
          } else {
            safeWrite({
              id: threadReqId,
              method: 'thread/start',
              params: {
                cwd,
                sandbox,
                approvalPolicy: 'never',
                ephemeral: Boolean(ephemeral),
                serviceName: 'agy_powertools',
                ...(model ? { model } : {}),
                ...(serviceTier ? { serviceTier } : {})
              }
            });
          }
          return;
        }

        if (msg.id === threadReqId) {
          const threadObj = msg.result?.thread;
          const tid = threadObj?.id || msg.result?.threadId || rootThreadId;
          if (tid) {
            rootThreadId = String(tid);
            rootTracker.threadId = rootThreadId;
          }
          // Per official doc: read session root from `thread.sessionId` rather than deriving from thread.id
          sessionTreeId = String(threadObj?.sessionId || rootThreadId || '');
          rootTracker.phase = 'thinking';
          emitUpdate('thread.started');

          const input = [{ type: 'text', text: String(prompt) }];
          for (const imgPath of Array.isArray(images) ? images : []) {
            if (typeof imgPath === 'string' && imgPath.trim()) {
              input.push({ type: 'localImage', path: imgPath.trim() });
            }
          }
          turnReqId = ++rpcSeq;
          // Official OpenAI App Server `turn/start` parameter is `effort` (not `reasoningEffort`)
          safeWrite({
            id: turnReqId,
            method: 'turn/start',
            params: {
              threadId: rootThreadId,
              input,
              ...(reasoningEffort ? { effort: reasoningEffort } : {}),
              ...(serviceTier ? { serviceTier } : {})
            }
          });
          return;
        }

        if (msg.id === turnReqId) {
          turnExecutionStarted = true;
          activeTurnId = String(msg.result?.turn?.id || msg.result?.turnId || activeTurnId || '');
          return;
        }
        return;
      }

      if (typeof msg.method === 'string') {
        handleNotification(msg);
      }
    };

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (interruptTimer) clearTimeout(interruptTimer);
      if (childSettleTimer) clearTimeout(childSettleTimer);
      termination?.dispose();
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };

    const onAbort = () => {
      aborted = true;
      if (handshakeComplete && rootThreadId && !shuttingDown) {
        interruptReqId = ++rpcSeq;
        safeWrite({
          id: interruptReqId,
          method: 'turn/interrupt',
          params: { threadId: rootThreadId, ...(activeTurnId ? { turnId: activeTurnId } : {}) }
        });
        interruptTimer = setTimeout(() => {
          termination?.terminate();
        }, INTERRUPT_GRACE_MS);
        interruptTimer.unref?.();
      } else {
        termination?.terminate();
      }
    };

    try {
      childProc = spawnFn(cleanBin, args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: platform !== 'win32',
        windowsHide: true,
        shell: false
      });
    } catch (err) {
      finish(makeCodedError(err?.code || 'codex-spawn-failed', `Failed to spawn Codex app-server: ${err?.message || err}`));
      return;
    }

    const completeChild = code => {
      if (settled) return;
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      const durationMs = Math.max(0, now() - startedAt);
      if (unsupportedDetected) {
        finish(makeCodedError('codex-app-server-unsupported', 'Codex CLI does not support app-server thread/turn RPC'));
        return;
      }
      if (aborted) {
        finish(createAbortError(signal?.reason));
        return;
      }
      if (stalledOut) {
        finish(makeCodedError('TIMEOUT', `Codex app-server stalled with no activity for ${idleTimeoutMs}ms`));
        return;
      }
      if (timedOut) {
        finish(makeCodedError('TIMEOUT', `Codex timed out after ${timeoutMs}ms`));
        return;
      }
      if (!handshakeComplete && !turnExecutionStarted && !rootTurnCompleted) {
        unsupportedBinaries.add(cleanBin);
        finish(makeCodedError('codex-app-server-unsupported', stderrText.trim() || `Codex app-server exited before handshake (code ${code})`));
        return;
      }
      if (turnFailedError || (!rootTurnCompleted && code !== 0)) {
        finish(makeCodedError(
          'codex-exec-failed',
          truncateText(turnFailedError || stderrText.trim() || `Codex app-server exited unexpectedly (code ${code})`, 500),
          { exitCode: typeof code === 'number' ? code : 1 }
        ));
        return;
      }

      const touch = summarizeTreeTouched();
      const effectiveThreadId = sessionTreeId || rootThreadId;
      const resumeCommand = (!ephemeral && effectiveThreadId && typeof buildResumeCommand === 'function')
        ? buildResumeCommand(effectiveThreadId)
        : '';
      finish(null, {
        ok: true,
        threadId: effectiveThreadId,
        resumeCommand,
        ...(ephemeral ? { ephemeral: true, resumable: false } : {}),
        text: rootTracker.finalText.trim(),
        steps: snapshotSteps(rootTracker.steps),
        children: buildChildrenSnapshot(),
        alerts: alerts.map(a => ({ ...a })),
        usage: { ...rootTracker.usage },
        lastInputTokens: rootTracker.usage.inputTokens,
        lastCachedTokens: rootTracker.usage.cachedInputTokens,
        contextWindow: rootTracker.contextWindow?.maxTokens || null,
        codexContextWindow: rootTracker.contextWindow ? { ...rootTracker.contextWindow } : null,
        speedTps: computeSpeedTps(durationMs),
        touchedFiles: touch.touchedFiles,
        totalAdded: touch.totalAdded,
        totalRemoved: touch.totalRemoved,
        warnings: alerts.map(a => a.message),
        durationMs
      });
    };

    termination = manageWorkerTermination(childProc, completeChild);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        termination?.terminate();
      }, timeoutMs);
      timer.unref?.();
    }
    resetIdleTimer();

    childProc.stdin?.on('error', () => {});
    childProc.stdout?.setEncoding('utf8');
    childProc.stdout?.on('data', chunk => {
      resetIdleTimer();
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });
    childProc.stderr?.setEncoding('utf8');
    childProc.stderr?.on('data', chunk => {
      resetIdleTimer();
      if (stderrText.length < MAX_STDERR_CHARS) {
        stderrText += chunk.slice(0, MAX_STDERR_CHARS - stderrText.length);
      }
    });
    childProc.once('error', err => {
      finish(makeCodedError(err?.code || 'codex-spawn-failed', `Codex app-server error: ${err?.message || err}`));
    });
    childProc.once('close', completeChild);

    // Kick off JSON-RPC handshake per OpenAI Codex App Server spec
    initReqId = ++rpcSeq;
    safeWrite({
      id: initReqId,
      method: 'initialize',
      params: {
        clientInfo: { name: 'agy-powertools', title: 'Agy Powertools', version: '2.20.0' },
        capabilities: { experimentalApi: true }
      }
    });
  });
}
