import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeOptionalCodexImages,
  normalizeOptionalEphemeral,
  normalizeOptionalServiceTier
} from '../lib/codex-bridge.mjs';
import {
  createExternalAgentService,
  DEFAULT_WORKER_TIMEOUT_MS,
  MAX_WORKER_TIMEOUT_MS,
  normalizeConversationId,
  parseExternalTarget,
  resolveParentConversationId
} from '../lib/external-agent.mjs';
import { buildLiveSnapshot } from '../lib/worker-state.mjs';
import { createWorkerInputBroker } from '../lib/worker-input-broker.mjs';
import { MCP_APP_CARD_HTML, MCP_APP_CARD_URI, MCP_APP_MIME_TYPE } from '../lib/mcp-app-card.mjs';
import { resolveMcpCardEnv } from '../lib/mcp-app-kit.mjs';
import { buildMcpCardSpec } from '../lib/mcp-app-spec.mjs';
import { runtimeRecords } from '../lib/runtime-control.mjs';
import {
  allocateBatchId,
  allocateRunId,
  createOrUpdateBatch,
  dispatchWakeViaSidecarOrLocal,
  evaluateBatchWakeup,
  listArmedBatchesForSession,
  markBatchAcked,
  normalizeBatchId,
  normalizeSafeSessionId,
  probeWakeupCapability,
  readBatch,
  readExternalNativeWakeupSetting,
  readExternalWakeupPolicy,
  resolveVerifiedWakeOwner,
  supersedeAutoSingleBatches,
  suppressBatchesForShutdown
} from '../lib/external-wakeup.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');

export const DEFAULT_WAIT_MS = 120_000;
export const MIN_WAIT_MS = 50;
export const MAX_WAIT_MS = 150_000;
export const MAX_FINISHED_BACKGROUND_JOBS = 64;

const STILL_RUNNING_MESSAGE = 'Worker is still running in the background. Call external_worker_run({ sessionId, waitOnly: true }) to continue waiting without restarting.';
const LIST_WORKERS_WAIT_HINT = 'Active workers continue running in the background across MCP calls. Call external_wait_workers({ members, until: "all", waitMs: 0 }) to await a batch with coalesced native wakeup, or external_worker_run({ sessionId, waitOnly: true }) to continue waiting for any active worker without restarting it.';

function readPluginVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return '2.18.0';
}

function resolveDataDir() {
  const fromEnv = (process.env.PLUGIN_DATA || process.env.AGY_POWERTOOLS_DATA_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
}

function normalizeWaitMs(raw, asyncRequested) {
  const num = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (Number.isFinite(num) && num > 0) {
    return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.floor(num)));
  }
  return num === 0 || asyncRequested ? 0 : DEFAULT_WAIT_MS;
}

function normalizeWorkerTimeoutMs(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_WORKER_TIMEOUT_MS;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_WORKER_TIMEOUT_MS;
  return Math.min(MAX_WORKER_TIMEOUT_MS, Math.max(50, Math.floor(num)));
}

function fallbackAllocateSessionId(target = '') {
  const kind = parseExternalTarget(target).kind;
  const prefix = kind === 'codex' || kind === 'claude' ? kind : (kind === 'companion' ? 'mod' : 'ext');
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export const SERVER_INFO = {
  name: 'agy-powertools_external',
  version: readPluginVersion()
};

export const TOOLS = [
  {
    name: 'external_list_workers',
    description: 'Inspect whether Powertools external subagents (子智能体 (Powertools)) are enabled in Settings, view the user configured default target, effort, allowModelOverride lock state, permission ceiling, and native reactive wakeupCapability, inspect local OpenAI Codex and on-demand Claude Code CLI availability and model catalogs, list Direct-API providers, and check active/recent subagent sessions. When allowModelOverride is false (default), omit target and reasoningEffort on external_ask / external_worker_run because configured settings are locked. Active workers include stillRunning: true and can be awaited with external_wait_workers or external_worker_run({ sessionId, waitOnly: true }).',
    inputSchema: {
      type: 'object',
      properties: {
        forceCatalog: {
          type: 'boolean',
          description: 'Optional flag to force-refresh both local Codex and Claude Code CLI catalogs.'
        },
        forceCodexCatalog: {
          type: 'boolean',
          description: 'Optional flag to bypass the 60s cache and force-refresh local OpenAI Codex binary detection and model discovery.'
        },
        includeClaudeCatalog: {
          type: 'boolean',
          description: 'Optional flag to probe local Claude Code CLI availability and model preferences on demand.'
        },
        forceClaudeCatalog: {
          type: 'boolean',
          description: 'Optional flag to bypass the cache and force-refresh local Claude Code CLI detection.'
        },
        includeCompanionCatalog: {
          type: 'boolean',
          description: 'Optional flag to probe trusted companion subagent adapters (mod:<adapterId>::<model>) on demand.'
        },
        forceCompanionCatalog: {
          type: 'boolean',
          description: 'Optional flag to bypass the 60s cache and force-refresh trusted companion subagent adapters.'
        },
        conversationId: {
          type: 'string',
          description: 'Optional Antigravity conversation ID to filter activeWorkers and recentWorkers to a single session.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'external_ask',
    description: 'Send a fast single-turn question, code explanation, or second-opinion request to the user configured Direct-API model, Native OpenAI Codex target, or native Claude Code target (子智能体 (Powertools)). Omit target and reasoningEffort by default to use the user configured Settings; when the user has not enabled model override in Settings, explicit target and reasoningEffort overrides are locked to the user configured settings. Returns a disabled notice when external subagents are turned off in Settings.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Optional target reference in <providerId>::<model>, codex::default, codex::<exact_slug>, claude::default, claude::<model>, mod:<adapterId>::default, or mod:<adapterId>::<model> format. Omit to use the user configured externalWorkerTarget; when the user has not enabled model override in Settings, explicit target overrides are locked to the configured externalWorkerTarget.'
        },
        prompt: {
          type: 'string',
          description: 'Question or prompt to send.'
        },
        systemPrompt: {
          type: 'string',
          description: 'Optional system instruction.'
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional thinking/reasoning effort override. Omit to use the user configured effort; when the user has not enabled model override in Settings, explicit reasoningEffort overrides are locked to the configured effort. Codex accepts the selected model supported values; Claude Code accepts low, medium, high, xhigh, and max; Custom Providers accept none, low, medium, high, xhigh.'
        },
        serviceTier: {
          type: 'string',
          description: 'Optional service tier override for Native Codex targets (e.g. default, priority, fast, flex, ultrafast). Omit to inherit externalCodexServiceTier or ~/.codex/config.toml.'
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local image file paths to attach via Codex --image (Native Codex targets only).'
        },
        ephemeral: {
          type: 'boolean',
          description: 'Disable native CLI session persistence with Codex --ephemeral or Claude --no-session-persistence.'
        },
        timeoutMs: {
          type: 'integer',
          description: 'Optional request timeout in milliseconds.'
        }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'external_worker_run',
    description: 'Delegate a local-codebase task to a Direct-API, Native OpenAI Codex, or native Claude Code external subagent (子智能体 (Powertools)). Always pass the absolute project cwd on launch or follow-up. Omit target and reasoningEffort by default to use the user configured Settings; when the user has not enabled model override in Settings, explicit target and reasoningEffort overrides are locked to the user configured settings. For parallel workers, launch each with waitMs: 0 (or async: true) so workers start even when Antigravity dispatches MCP calls serially, then group them with external_wait_workers({ members, until: "all", waitMs: 0 }). When a background call yields wakeArmed: true, stop polling and end your turn now because Antigravity will automatically wake you via <SYSTEM_MESSAGE> when finished; when wakeArmed is false, prefer Antigravity native schedule timer or bounded wait rather than tight polling. Ordinary calls default to a 120s wait (max 150s). Background workers have a 30-minute default execution timeout (max 60 min). Codex defaults to a 15-minute inactivity watchdog, and Claude Code defaults to 90 seconds. Use idleTimeoutMs to override it. Pass sessionId with a new prompt after completion to continue the session with full history. Permissions respect the user configured ceiling.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Optional target reference in <providerId>::<model>, codex::default, codex::<exact_slug>, claude::default, claude::<model>, mod:<adapterId>::default, or mod:<adapterId>::<model> format. Omit to use the user configured externalWorkerTarget; when the user has not enabled model override in Settings, explicit target overrides are locked to the configured externalWorkerTarget.'
        },
        prompt: {
          type: 'string',
          description: 'Clear task prompt or follow-up instructions for the external subagent. Required unless waitOnly is true with an existing sessionId.'
        },
        sessionId: {
          type: 'string',
          description: 'Optional sessionId returned by a previous external_worker_run call. Pass with waitOnly: true to continue waiting for a running background worker, or with prompt after completion to continue that session with full conversation history.'
        },
        role: {
          type: 'string',
          description: 'Short role title displayed in the Powertools subagent header and overview.'
        },
        cwd: {
          type: 'string',
          description: 'Always pass the absolute project workspace directory for launches and follow-ups. Omit for waitOnly status and result checks.'
        },
        permission: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'workspace-exec', 'full-access'],
          description: 'Requested permission tier, capped by user settings. Full access requires an explicit request and a full-access ceiling, and is available only for local Codex and Claude Code.'
        },
        reasoningEffort: {
          type: 'string',
          description: 'Optional thinking/reasoning effort override. Omit to use the user configured effort; when the user has not enabled model override in Settings, explicit reasoningEffort overrides are locked to the configured effort. Codex accepts the selected model supported values; Claude Code accepts low, medium, high, xhigh, and max; Custom Providers accept none, low, medium, high, xhigh.'
        },
        serviceTier: {
          type: 'string',
          description: 'Optional service tier override for Native Codex targets (e.g. default, priority, fast, flex, ultrafast). Omit to inherit externalCodexServiceTier or ~/.codex/config.toml.'
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local image file paths to attach via Codex --image (Native Codex targets only).'
        },
        ephemeral: {
          type: 'boolean',
          description: 'Disable native CLI session persistence and resume with Codex --ephemeral or Claude --no-session-persistence (Claude also omits prompt, steps, and output body from local run records).'
        },
        maxSteps: {
          type: 'integer',
          description: 'Maximum multi-turn tool steps for Direct-API targets (default 12, max 32).'
        },
        timeoutMs: {
          type: 'integer',
          description: 'Optional total background worker execution timeout in milliseconds (default 1800000 = 30 min, clamped up to 3600000 = 60 min). Decoupled from per-call waitMs.'
        },
        idleTimeoutMs: {
          type: 'integer',
          minimum: 1,
          description: 'Optional native CLI inactivity timeout in milliseconds. Defaults to 15 minutes for Codex and 90 seconds for Claude Code.'
        },
        waitMs: {
          type: 'integer',
          description: 'Per-call wait in milliseconds (default 120000, positive values clamped to 50..150000). Set 0 to launch or check status immediately, yielding { status: "running", stillRunning: true, sessionId } if the worker is active.'
        },
        async: {
          type: 'boolean',
          description: 'When true, use waitMs: 0 unless a positive waitMs is explicitly supplied.'
        },
        contextWindow: {
          anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
          description: 'Optional context window in tokens (for example 512000 or 512k). Omit to inherit; pass 0 to restore the model default.'
        },
        waitOnly: {
          type: 'boolean',
          description: 'When true with sessionId, attach to an already-running background worker (or retrieve its completed result) without starting a new turn or requiring prompt.'
        },
        batchId: {
          type: 'string',
          description: 'Optional batchId to group multiple background workers into a single coalesced completion wakeup.'
        },
        notifyOnComplete: {
          type: 'boolean',
          description: 'When true (default), arm native Antigravity reactive wakeup when this worker runs in the background so you can end your turn without polling.'
        },
        parentConversationId: {
          type: 'string',
          description: 'ID of the owning Antigravity conversation. Pass it when known, especially for parallel dispatch. Without a unique owner, the session appears under Unattributed.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'external_wait_workers',
    description: 'Await or inspect a batch of one or more background external workers (until "all" or "any") and arm a single coalesced native Antigravity reactive wakeup when still pending. Pass batchId or members: [{ sessionId, runId? }] with until: "all" (default) or "any". With waitMs: 0 (default), returns immediately and arms native push wakeup if available (wakeArmed: true -> stop polling and end your turn now). When wakeArmed is false, prefer Antigravity native schedule timer or bounded wait rather than repeated polling.',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: {
          type: 'string',
          description: 'Optional batchId previously returned by external_worker_run or external_wait_workers.'
        },
        members: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              sessionId: {
                type: 'string',
                description: 'Worker sessionId to include in this batch.'
              },
              runId: {
                type: 'string',
                description: 'Optional pinned runId for this worker.'
              }
            },
            required: ['sessionId'],
            additionalProperties: false
          },
          description: 'Optional list of background worker members to group and await in this batch.'
        },
        until: {
          type: 'string',
          enum: ['all', 'any'],
          description: 'Wake/return condition: "all" (default, wait until every member is terminal) or "any" (wake/return as soon as at least one member finishes).'
        },
        waitMs: {
          type: 'integer',
          description: 'Per-call wait in milliseconds (default 0 to inspect/arm immediately; positive values clamped to 50..150000 for bounded synchronous waiting).'
        },
        notifyOnComplete: {
          type: 'boolean',
          description: 'When true (default), arm native Antigravity reactive wakeup when members are still pending.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'external_stop_worker',
    description: 'Stop a running background external worker by sessionId (sends graceful interrupt such as Codex turn/interrupt, terminates the subprocess, and cancels pending single-worker wakeups). Use only when the user explicitly asks to stop/cancel a worker or when the delegated task is obsolete. Cross-conversation stops are blocked by default unless force: true is explicitly passed.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'The sessionId of the external worker to stop.'
        },
        reason: {
          type: 'string',
          description: 'Optional short reason recorded in the stop receipt.'
        },
        force: {
          type: 'boolean',
          description: 'Allow stopping a worker attributed to another conversation when explicitly requested by the user (default false).'
        }
      },
      required: ['sessionId'],
      additionalProperties: false
    }
  }
];

function sleepWithAbort(ms, signal) {
  return new Promise(resolvePromise => {
    if (signal?.aborted) {
      resolvePromise('cancelled');
      return;
    }
    let settled = false;
    let timer = null;
    const finish = reason => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolvePromise(reason);
    };
    const onAbort = () => finish('cancelled');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish('elapsed'), ms);
  });
}

function inferNativeBackend(target, sessionId) {
  const kind = parseExternalTarget(target).kind;
  if (kind === 'companion' || String(sessionId || '').startsWith('mod_')) return 'companion';
  if (kind === 'claude' || String(sessionId || '').startsWith('claude_')) return 'claude';
  if (kind === 'codex' || String(sessionId || '').startsWith('codex_')) return 'codex';
  return 'api';
}

function formatYieldMessage(wakeInfo = null) {
  if (!wakeInfo) return STILL_RUNNING_MESSAGE;
  if (wakeInfo.wakeArmed) {
    const batchPart = wakeInfo.batchId ? ` (batchId: ${wakeInfo.batchId})` : '';
    if (wakeInfo.wakeMode === 'hybrid') {
      if (wakeInfo.heartbeatIntervalSec > 0) {
        return `Worker is running in the background in hybrid wakeup mode${batchPart}: native completion push is armed with a ${wakeInfo.heartbeatIntervalSec}s fallback progress wakeup ceiling. You may optionally set a shorter Antigravity native schedule timer (< ${wakeInfo.heartbeatIntervalSec}s) with TimerCondition: "any" (auto-cancelled on completion or fallback; checking in resets the ${wakeInfo.heartbeatIntervalSec}s fallback), or simply end your turn to rely on the ${wakeInfo.heartbeatIntervalSec}s fallback and completion push.`;
      }
      return `Worker is running in the background in hybrid wakeup mode${batchPart}: native completion push is armed. You may optionally set your own Antigravity native schedule timer with TimerCondition: "any" (auto-cancelled when the worker finishes), or simply end your turn to wait for completion push.`;
    }
    const progressPart = wakeInfo.heartbeatIntervalSec > 0
      ? ` Periodic progress wakeups are also scheduled every ${wakeInfo.heartbeatIntervalSec}s while running.`
      : '';
    return `Worker is running in the background with native wakeup armed${batchPart}.${progressPart} Stop polling and end your turn now (do NOT start a schedule timer); Antigravity will automatically wake you via <SYSTEM_MESSAGE> when finished, then collect the result with external_wait_workers({ batchId }) or external_worker_run({ sessionId, waitOnly: true }).`;
  }
  if (wakeInfo.wakeMode === 'agent_timer') {
    const batchPart = wakeInfo.batchId ? ` (batchId: ${wakeInfo.batchId})` : '';
    return `Worker is running in the background${batchPart}. Wakeup mode is set to Agent timer (native push disabled): set your own Antigravity native schedule timer (e.g., 180-240s to keep prompt cache warm), then inspect or collect with external_wait_workers({ batchId, waitMs: 0 }) or external_worker_run({ sessionId, waitOnly: true }) and repeat schedule if still running.`;
  }
  const reason = wakeInfo.wakeFallbackReason ? ` (${wakeInfo.wakeFallbackReason})` : '';
  return `Worker is still running in the background; native push wakeup is unavailable${reason}. Prefer Antigravity native schedule (a single timer) or a bounded wait instead of tight polling, then call external_wait_workers or external_worker_run({ sessionId, waitOnly: true }) to continue waiting without restarting.`;
}

function buildStillRunningPayload(sessionId, worker = null, job = null, wakeInfo = null, pendingInputOverride = null) {
  const serviceTier = normalizeOptionalServiceTier(worker?.serviceTier);
  const nowTs = Date.now();
  const startedAt = Number(worker?.startedAt) || Number(job?.startedAt) || nowTs;
  const elapsedMs = Math.max(0, nowTs - startedAt);
  const durationMs = Math.max(Number(worker?.durationMs) || 0, elapsedMs);
  const target = worker?.target || job?.target || '';
  const backend = worker?.backend || inferNativeBackend(target, sessionId);
  const effectiveRunId = worker?.runId || job?.runId || '';

  const parentConversationId = normalizeConversationId(worker?.parentConversationId || job?.parentConversationId || '');
  const pendingInput = pendingInputOverride || worker?.pendingInput || null;
  const isNeedsInput = Boolean(pendingInput || worker?.status === 'needs_input');
  const snapshotSource = (pendingInput && !worker?.pendingInput)
    ? { ...(worker || {}), phase: 'needs_input', pendingInput }
    : worker;
  const liveSnapshot = buildLiveSnapshot(snapshotSource);

  return {
    ok: true,
    status: isNeedsInput ? 'needs_input' : 'running',
    stillRunning: true,
    sessionId,
    ...(effectiveRunId ? { runId: effectiveRunId } : {}),
    ...(parentConversationId ? { parentConversationId } : {}),
    role: worker?.role || job?.role || 'External Worker',
    backend,
    ...(target ? { target } : {}),
    ...(worker?.providerName ? { providerName: worker.providerName } : {}),
    model: worker?.model || '',
    ...(worker?.permission ? { permission: worker.permission } : {}),
    ...(worker?.effectivePermission ? { effectivePermission: worker.effectivePermission } : {}),
    startedAt,
    phase: worker?.phase || 'running',
    step: Number(worker?.step) || 0,
    ...(Number.isFinite(worker?.maxSteps) && worker.maxSteps > 0 ? { maxSteps: worker.maxSteps } : {}),
    durationMs,
    ...(worker?.contextWindow ? { contextWindow: worker.contextWindow } : {}),
    ...(worker?.usage ? { usage: worker.usage } : {}),
    ...(worker?.speedTps !== undefined && worker?.speedTps !== null ? { speedTps: worker.speedTps } : {}),
    touchedFiles: Array.isArray(worker?.touchedFiles) ? worker.touchedFiles : [],
    ...(Number.isFinite(worker?.totalAdded) ? { totalAdded: worker.totalAdded } : {}),
    ...(Number.isFinite(worker?.totalRemoved) ? { totalRemoved: worker.totalRemoved } : {}),
    ...(worker?.claudeSessionId && !worker?.ephemeral ? { claudeSessionId: worker.claudeSessionId } : {}),
    ...(worker?.adapterId ? { adapterId: worker.adapterId } : {}),
    ...(worker?.adapterModId ? { adapterModId: worker.adapterModId } : {}),
    ...(worker?.adapterSessionId && !worker?.ephemeral ? { adapterSessionId: worker.adapterSessionId } : {}),
    ...(backend === 'claude' && worker?.ephemeral ? { ephemeral: true, resumable: false } : {}),
    ...(worker?.codexThreadId ? { codexThreadId: worker.codexThreadId } : {}),
    ...(worker?.reasoningEffort ? { reasoningEffort: worker.reasoningEffort } : {}),
    ...(serviceTier ? { serviceTier } : {}),
    resumeCommand: worker?.ephemeral ? '' : (worker?.resumeCommand || ''),
    ...(wakeInfo ? {
      ...(wakeInfo.batchId ? { batchId: wakeInfo.batchId } : {}),
      wakeArmed: Boolean(wakeInfo.wakeArmed),
      wakeMode: wakeInfo.wakeMode,
      ...(wakeInfo.heartbeatIntervalSec > 0 ? { heartbeatIntervalSec: wakeInfo.heartbeatIntervalSec } : {}),
      ...(wakeInfo.wakeFallbackReason ? { wakeFallbackReason: wakeInfo.wakeFallbackReason } : {})
    } : {}),
    ...(pendingInput ? { pendingInput } : {}),
    ...(liveSnapshot ? { liveSnapshot } : {}),
    message: isNeedsInput
      ? `Worker requires input before continuing (${pendingInput?.prompt || 'question pending'}). Reply by calling external_worker_run({ sessionId: "${sessionId}", prompt: "<your answer>" }).`
      : formatYieldMessage(wakeInfo)
  };
}

function normalizeDiskSessionResult(sessionId, session = null, worker = null) {
  const turns = Array.isArray(session?.turns) ? session.turns : [];
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const isTerminal = st => ['completed', 'failed', 'timeout', 'aborted', 'stale'].includes(String(st || ''));
  const status = (worker?.status && isTerminal(worker.status) && !isTerminal(session?.status))
    ? worker.status
    : (session?.status || worker?.status || 'completed');
  const ok = status === 'completed';
  const backend = session?.backend
    || worker?.backend
    || inferNativeBackend(session?.target || worker?.target || '', sessionId);
  const finalText = (typeof lastTurn?.finalText === 'string' && lastTurn.finalText)
    ? lastTurn.finalText
    : (typeof worker?.summary === 'string' ? worker.summary : '');
  const errorMsg = (typeof session?.error === 'string' && session.error)
    || (typeof lastTurn?.error === 'string' && lastTurn.error)
    || (typeof worker?.error === 'string' && worker.error)
    || (status === 'stale'
      ? 'Worker process disconnected (stale).'
      : (!ok ? `Worker ended with status: ${status}` : ''));
  const isResumable = session?.ephemeral !== true
    && worker?.ephemeral !== true
    && session?.resumable !== false
    && worker?.resumable !== false
    && (backend === 'api'
      || (backend === 'codex' && Boolean(session?.codexThreadId || worker?.codexThreadId))
      || (backend === 'claude' && Boolean(session?.claudeSessionId || worker?.claudeSessionId))
      || (backend === 'companion' && Boolean(session?.adapterSessionId || worker?.adapterSessionId)));
  const code = !ok
    ? (status === 'aborted'
      ? 'ABORT_ERR'
      : (status === 'timeout'
        ? 'TIMEOUT'
        : (status === 'stale' ? 'worker-stale' : 'worker-failed')))
    : undefined;
  const touchedFiles = Array.isArray(session?.touchedFiles)
    ? session.touchedFiles
    : (Array.isArray(worker?.touchedFiles) ? worker.touchedFiles : []);
  const totalAdded = Number.isFinite(session?.totalAdded)
    ? session.totalAdded
    : (Number.isFinite(worker?.totalAdded) ? worker.totalAdded : 0);
  const totalRemoved = Number.isFinite(session?.totalRemoved)
    ? session.totalRemoved
    : (Number.isFinite(worker?.totalRemoved) ? worker.totalRemoved : 0);
  const usage = session?.usage || worker?.usage || {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0
  };
  const contextWindow = session?.contextWindow || worker?.contextWindow || null;
  const speedTps = session?.speedTps ?? worker?.speedTps ?? null;
  const steps = Number(session?.step ?? lastTurn?.steps?.length ?? worker?.step ?? 0) || 0;
  const durationMs = Number(lastTurn?.durationMs ?? session?.durationMs ?? worker?.durationMs ?? 0) || 0;
  const rawChildren = Array.isArray(session?.children) && session.children.length
    ? session.children
    : (Array.isArray(lastTurn?.children) && lastTurn.children.length
        ? lastTurn.children
        : (Array.isArray(worker?.children) ? worker.children : []));
  const childrenSummary = rawChildren
    .filter(c => c && typeof c === 'object' && (c.threadId || c.id))
    .map(c => ({
      threadId: String(c.threadId || c.id),
      nickname: String(c.nickname || c.threadId || c.id),
      status: String(c.status || 'completed')
    }));

  const parentConversationId = normalizeConversationId(session?.parentConversationId || worker?.parentConversationId || '');

  const diskEffort = session?.reasoningEffort || worker?.reasoningEffort || '';
  const diskRunId = session?.runId || worker?.runId || '';
  return {
    ok,
    backend,
    sessionId: session?.sessionId || worker?.sessionId || sessionId,
    ...(diskRunId ? { runId: diskRunId } : {}),
    ...(parentConversationId ? { parentConversationId } : {}),
    ...(backend === 'codex' ? {
      codexSource: session?.codexSource || worker?.codexSource || '',
      codexThreadId: session?.codexThreadId || worker?.codexThreadId || '',
      reasoningEffort: diskEffort,
      serviceTier: normalizeOptionalServiceTier(session?.serviceTier)
        || normalizeOptionalServiceTier(worker?.serviceTier) || '',
      resumeCommand: session?.resumeCommand || worker?.resumeCommand || ''
    } : backend === 'claude' ? {
      claudeSessionId: (session?.ephemeral || worker?.ephemeral) ? '' : (session?.claudeSessionId || worker?.claudeSessionId || ''),
      reasoningEffort: diskEffort,
      ...(session?.ephemeral || worker?.ephemeral ? { ephemeral: true, resumable: false } : {}),
      resumeCommand: (session?.ephemeral || worker?.ephemeral) ? '' : (session?.resumeCommand || worker?.resumeCommand || '')
    } : backend === 'companion' ? {
      adapterId: session?.adapterId || worker?.adapterId || '',
      adapterModId: session?.adapterModId || worker?.adapterModId || '',
      adapterSessionId: (session?.ephemeral || worker?.ephemeral) ? '' : (session?.adapterSessionId || worker?.adapterSessionId || ''),
      reasoningEffort: diskEffort,
      ...(session?.ephemeral || worker?.ephemeral ? { ephemeral: true, resumable: false } : {}),
      resumeCommand: (session?.ephemeral || worker?.ephemeral) ? '' : (session?.resumeCommand || worker?.resumeCommand || '')
    } : (diskEffort ? { reasoningEffort: diskEffort } : {})),
    target: session?.target || worker?.target || '',
    providerName: session?.providerName || worker?.providerName || '',
    model: session?.model || worker?.model || '',
    permission: session?.permission || worker?.permission || 'read-only',
    role: session?.role || worker?.role || 'External Worker',
    cwd: session?.cwd || worker?.cwd || '',
    text: finalText,
    finalText,
    touchedFiles,
    totalAdded,
    totalRemoved,
    usage,
    ...(contextWindow ? { contextWindow } : {}),
    speedTps,
    steps,
    ...(childrenSummary.length ? { children: childrenSummary } : {}),
    resumable: isResumable,
    durationMs,
    status,
    ...(!ok ? { code, error: errorMsg } : {})
  };
}

async function raceJobWithWait(job, { waitMs, signal, onProgress, hasPendingInputFn }) {
  if (job.done) {
    return { settled: true, result: job.result };
  }
  if (typeof hasPendingInputFn === 'function' && hasPendingInputFn()) {
    return { settled: false, reason: 'needs-input' };
  }

  if (typeof onProgress === 'function') {
    job.progressListeners.add(onProgress);
  }

  let timer = null;
  let onAbort = null;
  let onNeedsInput = null;
  try {
    return await new Promise(resolvePromise => {
      let finished = false;
      const done = val => {
        if (finished) return;
        finished = true;
        resolvePromise(val);
      };

      if (signal?.aborted) {
        done({ settled: false, reason: 'cancelled' });
        return;
      }

      onNeedsInput = () => done({ settled: false, reason: 'needs-input' });
      if (job.needsInputListeners) job.needsInputListeners.add(onNeedsInput);

      job.promise.then(
        res => done({ settled: true, result: res }),
        err => done({
          settled: true,
          result: {
            ok: false,
            sessionId: job.sessionId,
            status: 'failed',
            code: err?.code || 'worker-exception',
            error: err?.message || String(err)
          }
        })
      );

      onAbort = () => done({ settled: false, reason: 'cancelled' });
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => done({ settled: false, reason: 'wait-elapsed' }), waitMs);
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    if (onNeedsInput && job.needsInputListeners) job.needsInputListeners.delete(onNeedsInput);
    if (typeof onProgress === 'function') {
      job.progressListeners.delete(onProgress);
    }
  }
}

export function createExternalAgentMcpServer({
  service: injectedService,
  dataDir = resolveDataDir(),
  runtimeDir = join(dataDir, 'runtime'),
  env = process.env,
  fetchFn = globalThis.fetch,
  execFileFn,
  pluginRoot = PLUGIN_ROOT,
  now = () => Date.now(),
  writeMessage: writeMessageFn,
  maxFinishedJobs = MAX_FINISHED_BACKGROUND_JOBS,
  maxHeartbeatTicks = 10,
  heartbeatIntervalMsOverride = 0
} = {}) {
  const service = injectedService || createExternalAgentService({ dataDir });
  const backgroundJobs = new Map();
  const inFlightRequests = new Map();
  const inputBroker = createWorkerInputBroker({ now });
  let clientSupportsUi = false;
  const ownedBatchIds = new Set();
  const inFlightWakes = new Set();
  const batchHeartbeatTimers = new Map();
  let shuttingDown = false;

  function clearBatchHeartbeat(batchId) {
    const entry = batchHeartbeatTimers.get(batchId);
    if (!entry) return;
    if (entry.timer) clearInterval(entry.timer);
    batchHeartbeatTimers.delete(batchId);
  }

  function clearAllBatchHeartbeats() {
    for (const entry of batchHeartbeatTimers.values()) {
      if (entry?.timer) clearInterval(entry.timer);
    }
    batchHeartbeatTimers.clear();
  }

  function armBatchHeartbeat(batch, intervalSec) {
    clearBatchHeartbeat(batch.batchId);
    const delayMs = heartbeatIntervalMsOverride > 0
      ? Math.max(10, Number(heartbeatIntervalMsOverride))
      : Math.max(60_000, Number(intervalSec) * 1000);
    if (!(delayMs > 0) || shuttingDown) return;
    const capTicks = Math.max(1, Number(maxHeartbeatTicks) || 10);
    const state = { timer: null, ticks: 0 };
    state.timer = setInterval(() => {
      if (shuttingDown) {
        clearBatchHeartbeat(batch.batchId);
        return;
      }
      const latest = readBatch({ dataDir, batchId: batch.batchId });
      if (!latest || latest.state !== 'armed' || latest.generation !== batch.generation) {
        clearBatchHeartbeat(batch.batchId);
        return;
      }
      const snap = snapshotBatchMembers(latest.members || [], latest.until || 'all');
      if (snap.pendingCount === 0) {
        clearBatchHeartbeat(batch.batchId);
        return;
      }
      state.ticks += 1;
      const tick = state.ticks;
      if (tick >= capTicks) {
        clearBatchHeartbeat(batch.batchId);
      }
      const task = dispatchWakeViaSidecarOrLocal({
        dataDir,
        runtimeDir,
        batchId: latest.batchId,
        generation: latest.generation,
        wakeToken: latest.wakeToken,
        kind: 'progress',
        progressMeta: {
          pendingCount: snap.pendingCount,
          completedCount: snap.completedCount,
          totalCount: snap.pendingCount + snap.completedCount,
          tick,
          maxTicks: capTicks
        },
        env,
        fetchFn,
        execFileFn,
        now
      }).catch(() => {});
      inFlightWakes.add(task);
      task.finally(() => inFlightWakes.delete(task));
    }, delayMs);
    state.timer.unref?.();
    batchHeartbeatTimers.set(batch.batchId, state);
  }

  const writeMessage = typeof writeMessageFn === 'function'
    ? writeMessageFn
    : (msg => {
        try {
          process.stdout.write(JSON.stringify(msg) + '\n');
        } catch {}
      });

  function sendResult(id, result) {
    writeMessage({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message, data) {
    const err = { code, message };
    if (data !== undefined) err.data = data;
    writeMessage({ jsonrpc: '2.0', id, error: err });
  }

  function sendProgressNotification(progressToken, progress, total, message) {
    if (progressToken === undefined || progressToken === null) return;
    const params = {
      progressToken,
      progress,
      ...(Number.isFinite(total) && total > 0 ? { total } : {}),
      ...(message ? { message: String(message).slice(0, 240) } : {})
    };
    writeMessage({
      jsonrpc: '2.0',
      method: 'notifications/progress',
      params
    });
  }

  function pruneBackgroundJobs() {
    const cap = Math.max(1, Number(maxFinishedJobs) || MAX_FINISHED_BACKGROUND_JOBS);
    let finishedCount = 0;
    for (const job of backgroundJobs.values()) {
      if (job.done) finishedCount += 1;
    }
    if (finishedCount <= cap) return;
    for (const [sid, job] of backgroundJobs.entries()) {
      if (finishedCount <= cap) break;
      if (!job.done) continue;
      backgroundJobs.delete(sid);
      finishedCount -= 1;
    }
  }

  function readLiveWorker(sessionId) {
    if (typeof service.getWorkerStatus !== 'function') return null;
    try {
      const res = service.getWorkerStatus({ sessionId });
      return res?.found ? res.worker : null;
    } catch {
      return null;
    }
  }

  function readDiskDetail(sessionId) {
    if (typeof service.getSessionDetail !== 'function') return null;
    try {
      const res = service.getSessionDetail({ sessionId });
      return res?.ok ? res.session : null;
    } catch {
      return null;
    }
  }

  function attachRunId(res, fallbackRunId) {
    if (!res || typeof res !== 'object' || Array.isArray(res)) return res;
    if (res.runId || !fallbackRunId || !res.sessionId) return res;
    return { ...res, runId: fallbackRunId };
  }

  function collectMemberStatusForWake(member) {
    const sid = normalizeSafeSessionId(member?.sessionId);
    if (!sid) return null;
    const job = backgroundJobs.get(sid);
    if (job) {
      if (job.done) {
        const res = job.result || {};
        const status = typeof res.status === 'string' && res.status
          ? res.status
          : (res.ok === true ? 'completed' : 'failed');
        return {
          sessionId: sid,
          status,
          runId: job.runId || res.runId || member.runId || '',
          altRunId: job.serviceRunId || res.runId || '',
          role: res.role || job.role || member.role || 'External Worker'
        };
      }
      const live = readLiveWorker(sid);
      const pending = inputBroker.getPending(sid) || live?.pendingInput || null;
      return {
        sessionId: sid,
        status: (pending || live?.status === 'needs_input') ? 'needs_input' : 'running',
        runId: live?.runId || job.runId || member.runId || '',
        altRunId: job.serviceRunId || '',
        role: live?.role || job.role || member.role || 'External Worker'
      };
    }

    const live = readLiveWorker(sid);
    if (live && live.status === 'running') {
      return {
        sessionId: sid,
        status: 'running',
        runId: live.runId || member.runId || '',
        role: live.role || member.role || 'External Worker'
      };
    }
    const disk = readDiskDetail(sid);
    if (live || disk) {
      const status = live?.status || disk?.status || 'completed';
      return {
        sessionId: sid,
        status,
        runId: disk?.runId || live?.runId || member.runId || '',
        role: disk?.role || live?.role || member.role || 'External Worker'
      };
    }
    return {
      sessionId: sid,
      status: 'missing',
      runId: member.runId || '',
      role: member.role || 'External Worker'
    };
  }

  function scheduleWakeEvaluation(job) {
    if (shuttingDown) return;
    if (!job.yielded && !job.batchId && ownedBatchIds.size === 0) return;
    const task = (async () => {
      // Allow any active in-process waiter on job.promise to mark the batch acked first.
      await Promise.resolve();
      await Promise.resolve();
      if (shuttingDown) return;
      const armedBatches = listArmedBatchesForSession({
        dataDir,
        sessionId: job.sessionId,
        runId: job.runId,
        altRunId: job.serviceRunId || ''
      });
      if (!armedBatches.length) return;
      for (const batch of armedBatches) {
        if (shuttingDown) return;
        const memberStatuses = {};
        for (const m of Array.isArray(batch.members) ? batch.members : []) {
          const st = collectMemberStatusForWake(m);
          if (st) memberStatuses[st.sessionId] = st;
        }
        const evalRes = evaluateBatchWakeup({
          dataDir,
          batchId: batch.batchId,
          memberStatuses,
          now
        });
        if (!evalRes.shouldDispatch || shuttingDown) continue;
        clearBatchHeartbeat(evalRes.batchId);
        const retryDelays = [250, 750];
        for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
          if (shuttingDown) break;
          const res = await dispatchWakeViaSidecarOrLocal({
            dataDir,
            runtimeDir,
            batchId: evalRes.batchId,
            generation: evalRes.generation,
            wakeToken: evalRes.wakeToken,
            env,
            fetchFn,
            execFileFn,
            now
          });
          if (res?.ok === true || res?.code === 'sidecar-rejected') break;
          if (attempt < retryDelays.length) {
            await new Promise(resolveDelay => setTimeout(resolveDelay, retryDelays[attempt]));
          }
        }
      }
    })().catch(() => {});
    inFlightWakes.add(task);
    task.finally(() => inFlightWakes.delete(task));
  }

  async function resolveWakePlan({
    batchId = '',
    members = [],
    until = 'all',
    ownerConversationId = '',
    ownerVerified = false,
    notifyOnComplete = true,
    autoSingleWorker = false
  }) {
    const cleanBatchId = normalizeBatchId(batchId);
    const policy = readExternalWakeupPolicy(dataDir);
    let wakeFallbackReason = '';
    let canPush = false;

    if (notifyOnComplete === false) {
      wakeFallbackReason = 'notify_disabled';
    } else if (policy.mode === 'agent-timer') {
      wakeFallbackReason = 'agent_timer_mode';
    } else if (!policy.enabled) {
      wakeFallbackReason = 'setting_disabled';
    } else if (!ownerVerified || !ownerConversationId) {
      wakeFallbackReason = 'owner_unverified';
    } else {
      const cap = await probeWakeupCapability({ dataDir, runtimeDir, env, fetchFn, pluginRoot });
      if (cap.nativePushAvailable) {
        canPush = true;
      } else {
        wakeFallbackReason = cap.sidecarAvailable ? 'agentapi_unavailable' : 'sidecar_unavailable';
      }
    }

    if (canPush) {
      const batch = createOrUpdateBatch({
        dataDir,
        batchId: cleanBatchId,
        members,
        until,
        ownerConversationId,
        ownerVerified: true,
        notifyOnComplete: true,
        autoSingleWorker,
        now
      });
      ownedBatchIds.add(batch.batchId);
      if (!autoSingleWorker) {
        const sup = supersedeAutoSingleBatches({
          dataDir,
          excludeBatchId: batch.batchId,
          sessionIds: members.map(m => m.sessionId),
          now
        });
        for (const supId of (sup?.supersededBatchIds || [])) clearBatchHeartbeat(supId);
      }
      if (policy.intervalSec >= 60) {
        armBatchHeartbeat(batch, policy.intervalSec);
      } else {
        clearBatchHeartbeat(batch.batchId);
      }
      return {
        batchId: batch.batchId,
        wakeArmed: true,
        wakeMode: policy.mode === 'hybrid' ? 'hybrid' : 'push',
        heartbeatIntervalSec: policy.intervalSec,
        wakeFallbackReason: ''
      };
    }

    let fallbackBatchId = cleanBatchId;
    if (!autoSingleWorker || cleanBatchId) {
      const batch = createOrUpdateBatch({
        dataDir,
        batchId: cleanBatchId,
        members,
        until,
        ownerConversationId,
        ownerVerified: Boolean(ownerVerified && ownerConversationId),
        notifyOnComplete: false,
        autoSingleWorker,
        now
      });
      fallbackBatchId = batch.batchId;
      ownedBatchIds.add(batch.batchId);
      clearBatchHeartbeat(batch.batchId);
    }

    return {
      batchId: fallbackBatchId,
      wakeArmed: false,
      wakeMode: policy.mode === 'agent-timer' ? 'agent_timer' : 'schedule_fallback',
      heartbeatIntervalSec: 0,
      wakeFallbackReason
    };
  }

  async function waitOnBackgroundJob(job, { waitMs, signal, onProgress, waitOnly = false, notifyOnComplete, batchId = '' }) {
    job.activeWaiters += 1;
    let settledResult = null;
    let didSettle = false;
    try {
      if (waitMs === 0) {
        // Let an already-settled worker record its result without waiting on a timer.
        await Promise.resolve();
      } else {
        const outcome = await raceJobWithWait(job, {
          waitMs,
          signal,
          onProgress,
          hasPendingInputFn: () => Boolean(inputBroker.getPending(job.sessionId))
        });
        if (outcome.settled) {
          didSettle = true;
          settledResult = outcome.result;
        }
      }
      if (!didSettle && job.done) {
        didSettle = true;
        settledResult = job.result;
      }
    } finally {
      job.activeWaiters = Math.max(0, job.activeWaiters - 1);
    }

    if (didSettle) {
      if (waitOnly || job.yielded || job.batchId || ownedBatchIds.size > 0) {
        try {
          markBatchAcked({
            dataDir,
            batchId: normalizeBatchId(batchId) || '',
            sessionId: job.sessionId,
            runId: job.runId,
            now
          });
        } catch {}
      }
      pruneBackgroundJobs();
      return attachRunId(settledResult, job.runId);
    }

    job.yielded = true;
    const liveWorker = readLiveWorker(job.sessionId);
    if (liveWorker?.runId) {
      job.serviceRunId = liveWorker.runId;
      job.runId = liveWorker.runId;
    }

    const effectiveNotify = notifyOnComplete !== undefined
      ? (notifyOnComplete !== false)
      : (job.notifyOnComplete !== false);
    const requestedBatchId = normalizeBatchId(batchId);

    let wakeInfo = null;
    if (waitOnly && !requestedBatchId && effectiveNotify) {
      const existingArmed = listArmedBatchesForSession({
        dataDir,
        sessionId: job.sessionId,
        runId: job.runId
      });
      if (existingArmed.length > 0) {
        wakeInfo = {
          batchId: existingArmed[0].batchId,
          wakeArmed: true,
          wakeMode: 'push',
          wakeFallbackReason: ''
        };
      }
    }

    if (!wakeInfo) {
      const targetBatchId = requestedBatchId || job.batchId || '';
      const isExplicitBatch = Boolean(requestedBatchId || (job.batchId && !job.autoSingleBatch));
      wakeInfo = await resolveWakePlan({
        batchId: targetBatchId,
        members: [{
          sessionId: job.sessionId,
          runId: job.runId,
          role: liveWorker?.role || job.role
        }],
        until: 'all',
        ownerConversationId: job.verifiedOwnerId || '',
        ownerVerified: job.ownerVerified === true,
        notifyOnComplete: effectiveNotify,
        autoSingleWorker: !isExplicitBatch
      });
      if (wakeInfo.batchId && !job.batchId) {
        job.batchId = wakeInfo.batchId;
        job.autoSingleBatch = !isExplicitBatch;
      }
    }

    return buildStillRunningPayload(job.sessionId, liveWorker, job, wakeInfo, inputBroker.getPending(job.sessionId));
  }

  async function waitOnExternalDiskWorker(sessionId, initialWorker, { waitMs, signal, onProgress, wakeOwner = null, notifyOnComplete = true, batchId = '' }) {
    const deadline = Date.now() + waitMs;
    const pollIntervalMs = Math.min(250, Math.max(20, Math.floor(waitMs / 4)));
    let latestWorker = initialWorker;
    let lastEmitKey = `${latestWorker?.updatedAt || 0}:${latestWorker?.phase || ''}:${latestWorker?.step || 0}`;

    while (Date.now() < deadline && !signal?.aborted) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const reason = await sleepWithAbort(Math.min(pollIntervalMs, remaining), signal);
      if (reason === 'cancelled') break;

      const statusRes = typeof service.getWorkerStatus === 'function'
        ? service.getWorkerStatus({ sessionId })
        : null;
      if (!statusRes?.found) {
        const diskDetail = readDiskDetail(sessionId);
        if (diskDetail && diskDetail.status !== 'running') {
          try { markBatchAcked({ dataDir, sessionId, runId: diskDetail.runId || '', now }); } catch {}
          return normalizeDiskSessionResult(sessionId, diskDetail, null);
        }
        break;
      }

      latestWorker = statusRes.worker;
      if (latestWorker?.status !== 'running') {
        const diskDetail = readDiskDetail(sessionId);
        try { markBatchAcked({ dataDir, sessionId, runId: diskDetail?.runId || latestWorker?.runId || '', now }); } catch {}
        return normalizeDiskSessionResult(sessionId, diskDetail, latestWorker);
      }

      const emitKey = `${latestWorker.updatedAt || 0}:${latestWorker.phase || ''}:${latestWorker.step || 0}`;
      if (emitKey !== lastEmitKey) {
        lastEmitKey = emitKey;
        if (typeof onProgress === 'function') {
          onProgress({
            phase: latestWorker.phase || 'running',
            step: latestWorker.step,
            maxSteps: latestWorker.maxSteps,
            detail: latestWorker.phase || 'running'
          });
        }
      }
    }

    const finalStatus = typeof service.getWorkerStatus === 'function'
      ? service.getWorkerStatus({ sessionId })
      : null;
    if (finalStatus?.found && finalStatus.worker?.status !== 'running') {
      const diskDetail = readDiskDetail(sessionId);
      try { markBatchAcked({ dataDir, sessionId, runId: diskDetail?.runId || finalStatus.worker?.runId || '', now }); } catch {}
      return normalizeDiskSessionResult(sessionId, diskDetail, finalStatus.worker);
    }

    const finalWorker = finalStatus?.found ? finalStatus.worker : latestWorker;
    const existingArmed = listArmedBatchesForSession({
      dataDir,
      sessionId,
      runId: finalWorker?.runId || ''
    });
    const wakeInfo = existingArmed.length > 0
      ? {
          batchId: existingArmed[0].batchId,
          wakeArmed: true,
          wakeMode: 'push',
          wakeFallbackReason: ''
        }
      : {
          batchId: normalizeBatchId(batchId),
          wakeArmed: false,
          wakeMode: 'schedule_fallback',
          wakeFallbackReason: 'cross_process_worker'
        };
    return buildStillRunningPayload(sessionId, finalWorker, null, wakeInfo);
  }

  function snapshotBatchMembers(members, until = 'all') {
    const results = [];
    const pending = [];
    const missing = [];

    for (const member of members) {
      const sid = member.sessionId;
      const job = backgroundJobs.get(sid);
      if (job) {
        if (job.done) {
          results.push(attachRunId(job.result, job.runId));
        } else {
          const live = readLiveWorker(sid);
          if (live?.runId) {
            job.serviceRunId = live.runId;
            job.runId = live.runId;
          }
          pending.push(buildStillRunningPayload(sid, live, job, null, inputBroker.getPending(sid)));
        }
        continue;
      }

      const live = readLiveWorker(sid);
      const disk = live?.status === 'running' ? null : readDiskDetail(sid);
      if (!live && !disk) {
        missing.push({
          sessionId: sid,
          ...(member.runId ? { runId: member.runId } : {}),
          status: 'missing',
          error: `Worker session not found: ${sid}`
        });
        continue;
      }

      const currentStatus = live?.status || disk?.status || 'completed';
      if (currentStatus === 'running') {
        pending.push(buildStillRunningPayload(sid, live || disk, null, null));
      } else {
        results.push(normalizeDiskSessionResult(sid, disk, live));
      }
    }

    const completedCount = results.length;
    const pendingCount = pending.length;
    const terminalCount = results.length + missing.length;
    const conditionMet = until === 'any'
      ? terminalCount >= 1
      : pendingCount === 0;

    return {
      results,
      pending,
      missing,
      completedCount,
      pendingCount,
      conditionMet
    };
  }

  async function waitForBatchCondition(members, { until, waitMs, signal }) {
    const deadline = now() + waitMs;
    const trackedJobs = [];
    let hasDiskPending = false;
    for (const m of members) {
      const job = backgroundJobs.get(m.sessionId);
      if (job && !job.done) {
        trackedJobs.push(job);
      } else if (!job) {
        const live = readLiveWorker(m.sessionId);
        const disk = live?.status === 'running' ? null : readDiskDetail(m.sessionId);
        if ((live?.status || disk?.status) === 'running') {
          hasDiskPending = true;
        }
      }
    }

    for (const job of trackedJobs) job.activeWaiters += 1;
    let timer = null;
    let onAbort = null;
    try {
      while (!signal?.aborted) {
        const snap = snapshotBatchMembers(members, until);
        if (snap.conditionMet) return snap;
        const remaining = deadline - now();
        if (remaining <= 0) return snap;

        const activeInMem = members
          .map(m => backgroundJobs.get(m.sessionId))
          .filter(j => j && !j.done);

        const waitSlice = (!hasDiskPending && activeInMem.length > 0)
          ? remaining
          : Math.min(remaining, Math.min(200, Math.max(20, Math.floor(waitMs / 4))));

        await new Promise(resolvePromise => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            if (timer) { clearTimeout(timer); timer = null; }
            if (signal && onAbort) { signal.removeEventListener('abort', onAbort); onAbort = null; }
            resolvePromise();
          };
          onAbort = finish;
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(finish, waitSlice);
          if (until === 'any' || hasDiskPending) {
            for (const j of activeInMem) j.promise.then(finish, finish);
          } else if (activeInMem.length > 0) {
            Promise.allSettled(activeInMem.map(j => j.promise)).then(finish);
          }
        });
      }
      return snapshotBatchMembers(members, until);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      for (const job of trackedJobs) {
        job.activeWaiters = Math.max(0, job.activeWaiters - 1);
      }
    }
  }

  async function handleExternalWaitWorkers(args, { signal }) {
    const cleanBatchId = normalizeBatchId(args.batchId || '');
    if (args.batchId !== undefined && args.batchId !== null && String(args.batchId).trim() && !cleanBatchId) {
      return {
        ok: false,
        code: 'invalid-batch-id',
        error: 'Invalid batchId format'
      };
    }

    const existingBatch = cleanBatchId ? readBatch({ dataDir, batchId: cleanBatchId }) : null;
    const rawMembers = Array.isArray(args.members) ? args.members : [];
    const bySession = new Map();

    for (const m of Array.isArray(existingBatch?.members) ? existingBatch.members : []) {
      const sid = normalizeSafeSessionId(m?.sessionId);
      if (!sid) continue;
      bySession.set(sid, {
        sessionId: sid,
        runId: normalizeSafeSessionId(m?.runId || ''),
        role: m?.role || 'External Worker'
      });
    }
    for (const m of rawMembers) {
      const sid = normalizeSafeSessionId(m?.sessionId);
      if (!sid) continue;
      const prev = bySession.get(sid);
      const job = backgroundJobs.get(sid);
      const live = !job ? readLiveWorker(sid) : null;
      bySession.set(sid, {
        sessionId: sid,
        runId: normalizeSafeSessionId(m?.runId || '') || prev?.runId || job?.runId || live?.runId || '',
        role: job?.role || live?.role || prev?.role || 'External Worker'
      });
    }

    // Refresh runId/role from live in-memory jobs when missing
    for (const [sid, m] of bySession.entries()) {
      const job = backgroundJobs.get(sid);
      if (job) {
        if (!m.runId && job.runId) m.runId = job.runId;
        if (job.role) m.role = job.role;
      }
    }

    const effectiveMembers = [...bySession.values()];
    if (!effectiveMembers.length) {
      if (cleanBatchId && !existingBatch) {
        return {
          ok: false,
          code: 'batch-not-found',
          error: `Batch not found: ${cleanBatchId}`
        };
      }
      return {
        ok: false,
        code: 'members-required',
        error: 'Provide batchId or a non-empty members array'
      };
    }

    const until = args.until === 'any'
      ? 'any'
      : (args.until === 'all' ? 'all' : (existingBatch?.until === 'any' ? 'any' : 'all'));
    const notifyOnComplete = args.notifyOnComplete !== false;
    const waitMs = (args.waitMs === undefined || args.waitMs === null)
      ? 0
      : normalizeWaitMs(args.waitMs, false);

    // Resolve verified wake owner from hook/env, existing verified batch, or unanimously verified member jobs
    const directOwner = resolveVerifiedWakeOwner({
      dataDir,
      toolName: 'external_wait_workers',
      batchId: cleanBatchId,
      sessionId: effectiveMembers.length === 1 ? effectiveMembers[0].sessionId : '',
      memberSessionIds: effectiveMembers.map(m => m.sessionId),
      env,
      now
    });

    let effectiveOwnerVerified = false;
    let effectiveOwnerId = '';
    if (directOwner.verified) {
      effectiveOwnerVerified = true;
      effectiveOwnerId = directOwner.conversationId;
    } else if (existingBatch?.ownerVerified === true && existingBatch.ownerConversationId) {
      effectiveOwnerVerified = true;
      effectiveOwnerId = existingBatch.ownerConversationId;
    } else {
      const memberOwners = new Set();
      let allMembersVerified = effectiveMembers.length > 0;
      for (const m of effectiveMembers) {
        const job = backgroundJobs.get(m.sessionId);
        if (!job || job.ownerVerified !== true || !job.verifiedOwnerId) {
          allMembersVerified = false;
          break;
        }
        memberOwners.add(job.verifiedOwnerId);
      }
      if (allMembersVerified && memberOwners.size === 1) {
        effectiveOwnerVerified = true;
        effectiveOwnerId = [...memberOwners][0];
      }
    }

    let snap = snapshotBatchMembers(effectiveMembers, until);
    if (!snap.conditionMet && waitMs > 0) {
      snap = await waitForBatchCondition(effectiveMembers, { until, waitMs, signal });
    }

    const finalBatchId = cleanBatchId || allocateBatchId();
    ownedBatchIds.add(finalBatchId);

    if (snap.conditionMet) {
      if (!existingBatch) {
        createOrUpdateBatch({
          dataDir,
          batchId: finalBatchId,
          members: effectiveMembers,
          until,
          ownerConversationId: effectiveOwnerId,
          ownerVerified: effectiveOwnerVerified,
          notifyOnComplete: false,
          autoSingleWorker: false,
          now
        });
      }
      markBatchAcked({ dataDir, batchId: finalBatchId, now });
      for (const res of snap.results) {
        if (res?.sessionId) {
          try { markBatchAcked({ dataDir, sessionId: res.sessionId, runId: res.runId || '', now }); } catch {}
        }
      }
      if (until === 'all') {
        supersedeAutoSingleBatches({
          dataDir,
          excludeBatchId: finalBatchId,
          sessionIds: effectiveMembers.map(m => m.sessionId),
          now
        });
      }

      const doneMsg = snap.pendingCount === 0
        ? `All ${snap.completedCount} worker(s) in batch ${finalBatchId} have finished.`
        : `${snap.completedCount} worker(s) finished and ${snap.pendingCount} remain pending in batch ${finalBatchId}. Call external_wait_workers({ batchId: "${finalBatchId}", until: "all", waitMs: 0 }) to await the rest.`;

      return {
        ok: true,
        batchId: finalBatchId,
        until,
        ready: true,
        pendingCount: snap.pendingCount,
        completedCount: snap.completedCount,
        results: snap.results,
        pending: snap.pending,
        missing: snap.missing,
        wakeArmed: false,
        wakeMode: 'completed',
        wakeFallbackReason: '',
        message: doneMsg
      };
    }

    // Still pending: arm coalesced batch wakeup (superseding individual auto single-worker batches) or return schedule fallback
    const wakeInfo = await resolveWakePlan({
      batchId: finalBatchId,
      members: effectiveMembers,
      until,
      ownerConversationId: effectiveOwnerId,
      ownerVerified: effectiveOwnerVerified,
      notifyOnComplete,
      autoSingleWorker: false
    });

    const pendingMessage = wakeInfo.wakeArmed
      ? (wakeInfo.wakeMode === 'hybrid'
        ? (wakeInfo.heartbeatIntervalSec > 0
          ? `Batch ${wakeInfo.batchId} (${snap.pendingCount} pending, ${snap.completedCount} completed, until: "${until}") is running in hybrid wakeup mode: completion push is armed with a ${wakeInfo.heartbeatIntervalSec}s fallback progress wakeup ceiling. You may optionally schedule a shorter check-in timer (< ${wakeInfo.heartbeatIntervalSec}s) with TimerCondition: "any" (auto-cancelled on completion or fallback; checking in resets the fallback), or end your turn to rely on the ${wakeInfo.heartbeatIntervalSec}s fallback and completion push.`
          : `Batch ${wakeInfo.batchId} (${snap.pendingCount} pending, ${snap.completedCount} completed, until: "${until}") is running in hybrid wakeup mode: completion push is armed. You may optionally schedule your own check-in timer with TimerCondition: "any" (auto-cancelled on completion), or end your turn to wait for completion push.`)
        : `Batch ${wakeInfo.batchId} (${snap.pendingCount} pending, ${snap.completedCount} completed, until: "${until}") has native wakeup armed.${wakeInfo.heartbeatIntervalSec > 0 ? ` Periodic progress wakeups are also scheduled every ${wakeInfo.heartbeatIntervalSec}s.` : ''} Stop polling and end your turn now (do NOT start a schedule timer); Antigravity will automatically send one coalesced <SYSTEM_MESSAGE> when ready, then call external_wait_workers({ batchId: "${wakeInfo.batchId}" }).`)
      : (wakeInfo.wakeMode === 'agent_timer'
        ? `Batch ${wakeInfo.batchId} (${snap.pendingCount} pending, ${snap.completedCount} completed, until: "${until}") is running in Agent timer mode (native push disabled). Use Antigravity native schedule to set your own check-in timer (e.g., 180-240s to preserve prompt cache), then call external_wait_workers({ batchId: "${wakeInfo.batchId}", waitMs: 0 }) and repeat schedule if still running.`
        : `Batch ${wakeInfo.batchId} (${snap.pendingCount} pending, ${snap.completedCount} completed, until: "${until}") is running; native push wakeup is unavailable (${wakeInfo.wakeFallbackReason}). Use Antigravity native schedule (a single timer) or bounded wait, then call external_wait_workers({ batchId: "${wakeInfo.batchId}" }).`);

    return {
      ok: true,
      batchId: wakeInfo.batchId || finalBatchId,
      until,
      ready: false,
      pendingCount: snap.pendingCount,
      completedCount: snap.completedCount,
      results: snap.results,
      pending: snap.pending,
      missing: snap.missing,
      wakeArmed: wakeInfo.wakeArmed,
      wakeMode: wakeInfo.wakeMode,
      ...(wakeInfo.heartbeatIntervalSec > 0 ? { heartbeatIntervalSec: wakeInfo.heartbeatIntervalSec } : {}),
      wakeFallbackReason: wakeInfo.wakeFallbackReason,
      message: pendingMessage
    };
  }

  async function handleExternalWorkerRun(args, { signal, onProgress, meta = null }) {
    const waitOnly = args.waitOnly === true;
    const waitMs = normalizeWaitMs(args.waitMs, args.async === true);
    const cleanSessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    const requestedBatchId = normalizeBatchId(args.batchId || '');
    const hasNotifyArg = args.notifyOnComplete !== undefined;
    const notifyOnComplete = args.notifyOnComplete !== false;

    if (waitOnly) {
      if (!cleanSessionId) {
        return {
          ok: false,
          code: 'session-id-required',
          error: 'sessionId is required when waitOnly is true'
        };
      }

      const waitOwner = resolveVerifiedWakeOwner({
        dataDir,
        toolName: 'external_worker_run',
        sessionId: cleanSessionId,
        batchId: requestedBatchId,
        explicitId: args.parentConversationId || args.conversationId || '',
        meta,
        env,
        now
      });

      const existingJob = backgroundJobs.get(cleanSessionId);
      if (existingJob) {
        if (waitOwner.verified && !existingJob.ownerVerified) {
          existingJob.ownerVerified = true;
          existingJob.verifiedOwnerId = waitOwner.conversationId;
          existingJob.ownerSource = waitOwner.source;
        }
        return await waitOnBackgroundJob(existingJob, {
          waitMs,
          signal,
          onProgress,
          waitOnly: true,
          notifyOnComplete: hasNotifyArg ? notifyOnComplete : undefined,
          batchId: requestedBatchId
        });
      }

      const statusRes = typeof service.getWorkerStatus === 'function'
        ? service.getWorkerStatus({ sessionId: cleanSessionId })
        : null;
      const worker = statusRes?.found ? statusRes.worker : null;
      const diskDetail = worker?.status === 'running' ? null : readDiskDetail(cleanSessionId);

      if (!statusRes?.found && !diskDetail) {
        return {
          ok: false,
          code: 'session-not-found',
          error: statusRes?.error || `Worker session not found: ${cleanSessionId}`
        };
      }

      const currentStatus = worker?.status || diskDetail?.status || 'completed';
      if (currentStatus !== 'running') {
        try {
          markBatchAcked({
            dataDir,
            batchId: requestedBatchId,
            sessionId: cleanSessionId,
            runId: diskDetail?.runId || worker?.runId || '',
            now
          });
        } catch {}
        return normalizeDiskSessionResult(cleanSessionId, diskDetail, worker);
      }
      if (waitMs === 0) {
        const existingArmed = listArmedBatchesForSession({
          dataDir,
          sessionId: cleanSessionId,
          runId: (worker || diskDetail)?.runId || ''
        });
        const wakeInfo = existingArmed.length > 0
          ? {
              batchId: existingArmed[0].batchId,
              wakeArmed: true,
              wakeMode: 'push',
              wakeFallbackReason: ''
            }
          : {
              batchId: requestedBatchId,
              wakeArmed: false,
              wakeMode: 'schedule_fallback',
              wakeFallbackReason: 'cross_process_worker'
            };
        return buildStillRunningPayload(cleanSessionId, worker || diskDetail, null, wakeInfo);
      }

      return await waitOnExternalDiskWorker(cleanSessionId, worker || diskDetail, {
        waitMs,
        signal,
        onProgress,
        wakeOwner: waitOwner,
        notifyOnComplete,
        batchId: requestedBatchId
      });
    }

    if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
      return {
        ok: false,
        code: 'prompt-required',
        error: 'Prompt must be a non-empty string unless waitOnly is true with sessionId'
      };
    }

    const isResume = Boolean(cleanSessionId);
    if (isResume && inputBroker.getPending(cleanSessionId) && typeof args.prompt === 'string' && args.prompt.trim()) {
      const resolved = inputBroker.resolveInput(cleanSessionId, args.prompt);
      if (resolved.ok) {
        const activeJob = backgroundJobs.get(cleanSessionId);
        if (activeJob && !activeJob.done) {
          return await waitOnBackgroundJob(activeJob, {
            waitMs,
            signal,
            onProgress,
            waitOnly: true,
            notifyOnComplete: hasNotifyArg ? notifyOnComplete : undefined,
            batchId: requestedBatchId
          });
        }
        return { ok: true, sessionId: cleanSessionId, status: 'running', inputAccepted: true, requestId: resolved.requestId };
      }
    }

    // If this sessionId is already actively running in this MCP server, never spawn a duplicate child.
    if (cleanSessionId) {
      const activeJob = backgroundJobs.get(cleanSessionId);
      if (activeJob && !activeJob.done) {
        return await waitOnBackgroundJob(activeJob, {
          waitMs,
          signal,
          onProgress,
          waitOnly: false,
          notifyOnComplete: hasNotifyArg ? notifyOnComplete : undefined,
          batchId: requestedBatchId
        });
      }
    }
    const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : '';
    const jobSessionId = isResume
      ? cleanSessionId
      : (typeof service.allocateSessionId === 'function'
        ? service.allocateSessionId(args.target)
        : fallbackAllocateSessionId(args.target));
    const workerTimeoutMs = normalizeWorkerTimeoutMs(args.timeoutMs);
    const jobRole = typeof args.role === 'string' && args.role.trim()
      ? args.role.trim().slice(0, 80)
      : 'External Worker';
    const jobTarget = typeof args.target === 'string' ? args.target.trim() : '';
    const wakeOwner = resolveVerifiedWakeOwner({
      dataDir,
      toolName: 'external_worker_run',
      prompt: args.prompt,
      cwd,
      role: jobRole,
      sessionId: isResume ? cleanSessionId : '',
      batchId: requestedBatchId,
      explicitId: args.parentConversationId || args.conversationId || '',
      meta,
      env,
      now
    });
    const existingResumeParent = isResume
      ? normalizeConversationId(readLiveWorker(cleanSessionId)?.parentConversationId || readDiskDetail(cleanSessionId)?.parentConversationId || '')
      : '';
    const resolvedParentConversationId = (wakeOwner.verified && wakeOwner.source === 'pre-tool-hook' ? wakeOwner.conversationId : '')
      || existingResumeParent
      || resolveParentConversationId({
        explicitId: args.parentConversationId || args.conversationId || '',
        meta,
        toolName: 'external_worker_run',
        prompt: args.prompt,
        role: jobRole,
        cwd,
        allowActiveIdFallback: Boolean(cwd),
        sessionId: isResume ? cleanSessionId : '',
        dataDir,
        env
      });
    const effectiveOwnerVerified = wakeOwner.verified === true && (
      wakeOwner.source === 'pre-tool-hook' ||
      resolvedParentConversationId === wakeOwner.conversationId
    );
    const effectiveVerifiedOwnerId = effectiveOwnerVerified ? wakeOwner.conversationId : '';

    const job = {
      sessionId: jobSessionId,
      runId: allocateRunId(),
      serviceRunId: '',
      parentConversationId: resolvedParentConversationId,
      ownerVerified: effectiveOwnerVerified,
      verifiedOwnerId: effectiveVerifiedOwnerId,
      ownerSource: effectiveOwnerVerified ? (wakeOwner.source || '') : '',
      batchId: requestedBatchId,
      autoSingleBatch: !requestedBatchId,
      notifyOnComplete,
      activeWaiters: 0,
      startedAt: now(),
      finishedAt: null,
      role: jobRole,
      target: jobTarget,
      done: false,
      yielded: false,
      result: null,
      error: null,
      progressListeners: new Set(),
      needsInputListeners: new Set(),
      promise: null
    };

    // Refresh Map insertion order so pruning removes oldest finished entries first.
    backgroundJobs.delete(jobSessionId);
    backgroundJobs.set(jobSessionId, job);

    const forwardProgress = evt => {
      if (evt?.runId && !job.serviceRunId) {
        job.serviceRunId = evt.runId;
        job.runId = evt.runId;
      }
      for (const listener of [...job.progressListeners]) {
        try { listener(evt); } catch {}
      }
    };

    const runOpts = {
      target: args.target,
      prompt: args.prompt,
      sessionId: isResume ? cleanSessionId : '',
      ...(isResume ? {} : { initialSessionId: jobSessionId }),
      initialRunId: job.runId,
      ...(resolvedParentConversationId ? { parentConversationId: resolvedParentConversationId } : {}),
      ...(meta ? { meta } : {}),
      role: args.role,
      cwd,
      permission: args.permission,
      reasoningEffort: args.reasoningEffort,
      contextWindow: args.contextWindow,
      serviceTier: args.serviceTier,
      images: args.images,
      ephemeral: args.ephemeral,
      maxSteps: args.maxSteps,
      timeoutMs: workerTimeoutMs,
      ...(args.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: args.idleTimeoutMs }),
      onProgress: forwardProgress,
      onUserInputRequest: async req => {
        const pendingObj = req?.pendingInput || {
          requestId: String(req?.id || 'req_1'),
          kind: 'input',
          prompt: String(req?.params?.question || req?.params?.prompt || 'Codex 请求补充输入')
        };
        const timeoutOverride = (Number.isFinite(req?.autoResolutionMs) && req.autoResolutionMs > 0)
          ? { timeoutMs: req.autoResolutionMs }
          : {};
        const waitPromise = inputBroker.register(jobSessionId, pendingObj, timeoutOverride);
        for (const listener of [...job.needsInputListeners]) {
          try { listener(pendingObj); } catch {}
        }
        scheduleWakeEvaluation(job);
        const reply = await waitPromise;
        if (reply?.ok) {
          return { answer: reply.answer };
        }
        return { answers: {} };
      }
    };

    let rawPromise;
    try {
      rawPromise = Promise.resolve(service.runWorker(runOpts));
    } catch (err) {
      rawPromise = Promise.reject(err);
    }

    job.promise = rawPromise.then(
      res => {
        if (res?.runId) {
          job.serviceRunId = res.runId;
          if (!job.yielded) job.runId = res.runId;
        }
        inputBroker.cancelInput(jobSessionId, 'turn-finished');
        const finalRes = attachRunId(res, job.runId);
        job.done = true;
        job.finishedAt = now();
        job.result = finalRes;
        if (finalRes?.ok === false && !finalRes.sessionId && !job.yielded && backgroundJobs.get(jobSessionId) === job) {
          backgroundJobs.delete(jobSessionId);
        }
        pruneBackgroundJobs();
        scheduleWakeEvaluation(job);
        return finalRes;
      },
      err => {
        const errPayload = {
          ok: false,
          sessionId: jobSessionId,
          runId: job.runId,
          status: 'failed',
          code: err?.code || 'worker-exception',
          error: err?.message || String(err)
        };
        job.done = true;
        job.finishedAt = now();
        job.error = err;
        job.result = errPayload;
        pruneBackgroundJobs();
        scheduleWakeEvaluation(job);
        return errPayload;
      }
    );

    return await waitOnBackgroundJob(job, {
      waitMs,
      signal,
      onProgress,
      waitOnly: false,
      notifyOnComplete,
      batchId: requestedBatchId
    });
  }

  function normalizeEffortEntries(rawEfforts) {
    if (!Array.isArray(rawEfforts)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawEfforts) {
      const effort = typeof item === 'string'
        ? item.trim()
        : (typeof item?.reasoningEffort === 'string' ? item.reasoningEffort.trim() : '');
      if (!effort || seen.has(effort)) continue;
      seen.add(effort);
      const description = typeof item === 'object' && typeof item?.description === 'string'
        ? item.description.trim()
        : '';
      out.push({ effort, description });
    }
    return out;
  }

  function normalizeServiceTiers(rawTiers) {
    if (!Array.isArray(rawTiers)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawTiers) {
      const tier = typeof item === 'string'
        ? item.trim()
        : (typeof item?.serviceTier === 'string' ? item.serviceTier.trim() : (typeof item?.tier === 'string' ? item.tier.trim() : ''));
      if (!tier || seen.has(tier)) continue;
      seen.add(tier);
      const name = typeof item === 'object' && typeof item?.name === 'string' ? item.name.trim() : '';
      const description = typeof item === 'object' && typeof item?.description === 'string' ? item.description.trim() : '';
      if (name || description) {
        out.push({ tier, ...(name ? { name } : {}), ...(description ? { description } : {}) });
      } else {
        out.push(tier);
      }
    }
    return out;
  }

  function groupModelsForMcp(rawModels, fallbackEfforts = []) {
    if (!Array.isArray(rawModels)) return { modelCount: 0, modelGroups: [] };
    // 1. Collect canonical (most frequent) non-empty description per effort level
    const descCounts = new Map();
    const parsed = rawModels.filter(m => m && typeof m === 'object' && typeof m.model === 'string').map(m => {
      const rawEff = m.supportedReasoningEfforts ?? m.supportedReasoningLevels;
      const efforts = normalizeEffortEntries(Array.isArray(rawEff) ? rawEff : fallbackEfforts);
      for (const e of efforts) {
        if (!e.description) continue;
        if (!descCounts.has(e.effort)) descCounts.set(e.effort, new Map());
        const map = descCounts.get(e.effort);
        map.set(e.description, (map.get(e.description) || 0) + 1);
      }
      return {
        model: m.model,
        isDefault: Boolean(m.isDefault),
        defaultEffort: typeof m.defaultReasoningEffort === 'string' ? m.defaultReasoningEffort.trim() : '',
        description: typeof m.description === 'string' ? m.description.trim() : '',
        contextWindow: Number.isFinite(Number(m.contextWindow)) && Number(m.contextWindow) > 0 ? Number(m.contextWindow) : 0,
        efforts,
        serviceTiers: normalizeServiceTiers(m.supportedServiceTiers)
      };
    });

    const effortDescriptions = {};
    for (const [effort, map] of descCounts.entries()) {
      let best = '';
      let bestCount = -1;
      for (const [desc, count] of map.entries()) {
        if (count > bestCount) { best = desc; bestCount = count; }
      }
      if (best) effortDescriptions[effort] = best;
    }

    // 2. Group models sharing identical (efforts + custom effort descriptions, serviceTiers, contextWindow)
    const groups = new Map();
    for (const m of parsed) {
      const compactEfforts = m.efforts.map(e => (
        e.description && effortDescriptions[e.effort] !== e.description
          ? { effort: e.effort, description: e.description }
          : e.effort
      ));
      const key = JSON.stringify({
        efforts: compactEfforts,
        serviceTiers: m.serviceTiers,
        contextWindow: m.contextWindow
      });
      if (!groups.has(key)) {
        groups.set(key, {
          ...(m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
          ...(compactEfforts.length ? { efforts: compactEfforts } : {}),
          ...(m.serviceTiers.length ? { serviceTiers: m.serviceTiers } : {}),
          models: []
        });
      }
      const hasExtra = Boolean(m.isDefault || m.defaultEffort || m.description);
      groups.get(key).models.push(hasExtra ? {
        model: m.model,
        ...(m.isDefault ? { isDefault: true } : {}),
        ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
        ...(m.description ? { description: m.description } : {})
      } : m.model);
    }

    return {
      modelCount: parsed.length,
      ...(Object.keys(effortDescriptions).length ? { effortDescriptions } : {}),
      modelGroups: [...groups.values()]
    };
  }

  function compactListPayloadForMcp(rawList) {
    if (!rawList || typeof rawList !== 'object') return rawList;
    const out = { ...rawList };
    if (out.codex && typeof out.codex === 'object' && Array.isArray(out.codex.models)) {
      const { models: _drop, ...codexRest } = out.codex;
      out.codex = {
        ...codexRest,
        ...groupModelsForMcp(out.codex.models)
      };
    }
    if (Array.isArray(out.companions)) {
      out.companions = out.companions.map(comp => {
        if (!comp || typeof comp !== 'object' || !Array.isArray(comp.models)) return comp;
        const { models: _drop, ...compRest } = comp;
        const fallbackEfforts = Array.isArray(comp.capabilities?.efforts) ? comp.capabilities.efforts : [];
        return {
          ...compRest,
          ...groupModelsForMcp(comp.models, fallbackEfforts)
        };
      });
    }
    return out;
  }

  async function handleExternalListWorkers(args) {
    const filterConvId = normalizeConversationId(args.conversationId || '');
    const rawList = compactListPayloadForMcp(await service.listWorkers({
      forceCodexCatalog: Boolean(args.forceCodexCatalog),
      ...(args.forceCatalog ? { forceCatalog: true } : {}),
      ...(args.includeClaudeCatalog ? { includeClaudeCatalog: true } : {}),
      ...(args.forceClaudeCatalog ? { forceClaudeCatalog: true } : {}),
      ...(args.includeCompanionCatalog ? { includeCompanionCatalog: true } : {}),
      ...(args.forceCompanionCatalog ? { forceCompanionCatalog: true } : {}),
      ...(filterConvId ? { conversationId: filterConvId } : {})
    }));
    const activeWorkers = Array.isArray(rawList?.activeWorkers)
      ? rawList.activeWorkers.map(worker => {
          const job = worker?.sessionId ? backgroundJobs.get(worker.sessionId) : null;
          const runId = worker?.runId || job?.runId || '';
          return {
            ...worker,
            ...(runId ? { runId } : {}),
            stillRunning: worker?.status !== 'stale'
          };
        })
      : [];

    const seenActiveIds = new Set(activeWorkers.map(w => w?.sessionId).filter(Boolean));
    for (const [sid, job] of backgroundJobs.entries()) {
      if (job.done || seenActiveIds.has(sid)) continue;
      if (filterConvId && normalizeConversationId(job.parentConversationId || '') !== filterConvId) continue;
      activeWorkers.unshift({
        sessionId: sid,
        ...(job.runId ? { runId: job.runId } : {}),
        ...(job.parentConversationId ? { parentConversationId: job.parentConversationId } : {}),
        role: job.role,
        target: job.target,
        backend: inferNativeBackend(job.target, sid),
        status: 'running',
        phase: 'running',
        startedAt: job.startedAt,
        durationMs: Math.max(0, now() - job.startedAt),
        stillRunning: true
      });
    }

    const wakePolicy = readExternalWakeupPolicy(dataDir);
    const nativeWakeupEnabled = wakePolicy.enabled && wakePolicy.mode !== 'agent-timer';
    const wakeProbe = await probeWakeupCapability({ dataDir, runtimeDir, env, fetchFn, pluginRoot });

    return {
      ...rawList,
      activeWorkers,
      wakeupCapability: {
        enabled: nativeWakeupEnabled,
        ...(wakePolicy.mode !== 'push' ? { mode: wakePolicy.mode } : {}),
        ...(wakePolicy.intervalSec > 0 ? { intervalSec: wakePolicy.intervalSec } : {}),
        nativePushAvailable: Boolean(nativeWakeupEnabled && wakeProbe.nativePushAvailable),
        via: wakeProbe.via,
        sidecarAvailable: wakeProbe.sidecarAvailable,
        preToolHookConfigured: wakeProbe.preToolHookConfigured
      },
      backgroundWaitHint: LIST_WORKERS_WAIT_HINT
    };
  }

  async function handleExternalStopWorker(args = {}) {
    const sid = normalizeSafeSessionId(args.sessionId || '');
    if (!sid) {
      return { ok: false, code: 'invalid-session-id', error: 'Invalid or missing sessionId.' };
    }
    const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 200) : '';
    const force = args.force === true;
    const job = backgroundJobs.get(sid) || null;
    const live = readLiveWorker(sid);
    const disk = readDiskDetail(sid);

    if (!job && !live && !disk) {
      return {
        ok: false,
        code: 'session-not-found',
        sessionId: sid,
        error: `External worker session not found: ${sid}`
      };
    }

    const role = String(live?.role || job?.role || disk?.role || sid);
    const model = String(live?.model || disk?.model || '');
    const targetOwnerId = normalizeConversationId(
      job?.verifiedOwnerId || job?.parentConversationId || live?.parentConversationId || disk?.parentConversationId || ''
    );
    const callerOwner = resolveVerifiedWakeOwner({
      dataDir,
      toolName: 'external_stop_worker',
      sessionId: sid,
      env,
      now
    });
    const callerOwnerId = callerOwner?.verified ? normalizeConversationId(callerOwner.conversationId) : '';
    const nowTs = now();
    const startedAt = Number(live?.startedAt || job?.startedAt || disk?.startedAt || 0);
    const durationMs = Math.max(
      Number(live?.durationMs || disk?.durationMs || 0),
      startedAt > 0 ? Math.max(0, nowTs - startedAt) : 0
    );
    const touchedFiles = Array.isArray(live?.touchedFiles)
      ? live.touchedFiles
      : (Array.isArray(disk?.touchedFiles) ? disk.touchedFiles : []);
    const isLiveActive = Boolean(live && (live.status === 'running' || live.status === 'starting' || live.status === 'needs_input'));
    const isActive = Boolean((job && !job.done) || isLiveActive);
    const currentStatus = isActive
      ? (live?.status || 'running')
      : String(live?.status || disk?.status || (job?.done ? (job.result?.status || 'completed') : 'completed'));

    if (!force && callerOwnerId && targetOwnerId && callerOwnerId !== targetOwnerId) {
      return {
        ok: false,
        code: 'cross-conversation-denied',
        sessionId: sid,
        role,
        ...(model ? { model } : {}),
        status: currentStatus,
        durationMs,
        error: `Worker "${role}" (${sid}) belongs to another conversation. Pass force: true only if the user explicitly requested stopping it across conversations.`
      };
    }

    if (!isActive) {
      return {
        ok: true,
        sessionId: sid,
        role,
        ...(model ? { model } : {}),
        status: currentStatus,
        stopped: false,
        alreadyStopped: true,
        durationMs,
        touchedFiles,
        message: `External worker "${role}" (${sid}) has already finished with status "${currentStatus}".`
      };
    }

    inputBroker.cancelInput(sid, 'aborted');
    const armed = listArmedBatchesForSession({
      dataDir,
      sessionId: sid,
      runId: job?.runId || live?.runId || '',
      altRunId: job?.serviceRunId || ''
    });
    for (const batch of armed) {
      if (Array.isArray(batch.members) && batch.members.length <= 1) {
        clearBatchHeartbeat(batch.batchId);
        markBatchAcked({ dataDir, batchId: batch.batchId, now });
      }
    }

    const abortRes = (typeof service.abortWorker === 'function')
      ? service.abortWorker({ sessionId: sid })
      : { ok: false, code: 'abort-unavailable', error: 'Abort unavailable' };
    if (abortRes?.ok === false) {
      return {
        ok: false,
        code: abortRes.code || 'abort-failed',
        sessionId: sid,
        role,
        ...(model ? { model } : {}),
        status: currentStatus,
        durationMs,
        error: abortRes.error || `Failed to stop worker: ${sid}`
      };
    }

    return {
      ok: true,
      sessionId: sid,
      role,
      ...(model ? { model } : {}),
      status: 'aborted',
      stopped: true,
      alreadyStopped: false,
      inProcess: Boolean(abortRes?.inProcess),
      ...(reason ? { reason } : {}),
      durationMs,
      touchedFiles,
      message: `Stopped external worker "${role}" (${sid}).`
    };
  }

  async function handleToolCall(params, signal) {
    const name = typeof params?.name === 'string' ? params.name : '';
    const args = (params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
      ? params.arguments
      : {};
    const progressToken = params?._meta?.progressToken;

    let progressStep = 0;
    const onProgress = evt => {
      progressStep += 1;
      const phase = evt?.phase ? `[${evt.phase}] ` : '';
      const detail = evt?.detail || '';
      const total = Number.isFinite(evt?.maxSteps) && evt.maxSteps > 0 ? evt.maxSteps : undefined;
      const current = Number.isFinite(evt?.step) && evt.step > 0 ? evt.step : progressStep;
      sendProgressNotification(progressToken, current, total, `${phase}${detail}`.trim());
    };

    try {
      let payload;
      if ((name === 'external_ask' || name === 'external_worker_run')
          && normalizeOptionalServiceTier(args.serviceTier) === null) {
        payload = { ok: false, code: 'invalid-service-tier', error: 'Invalid Codex service tier' };
      } else if ((name === 'external_ask' || name === 'external_worker_run')
          && normalizeOptionalEphemeral(args.ephemeral) === null) {
        payload = { ok: false, code: 'invalid-ephemeral', error: 'ephemeral must be a boolean' };
      } else if ((name === 'external_ask' || name === 'external_worker_run')
          && args.images !== undefined && args.images !== null
          && !normalizeOptionalCodexImages(args.images, { checkExists: false }).ok) {
        const imgCheck = normalizeOptionalCodexImages(args.images, { checkExists: false });
        payload = { ok: false, code: imgCheck.code || 'invalid-image', error: imgCheck.error || 'Invalid image path' };
      } else if (name === 'external_list_workers') {
        payload = await handleExternalListWorkers(args);
      } else if (name === 'external_ask') {
        payload = await service.ask({
          target: args.target,
          prompt: args.prompt,
          systemPrompt: args.systemPrompt,
          reasoningEffort: args.reasoningEffort,
          serviceTier: args.serviceTier,
          images: args.images,
          ephemeral: args.ephemeral,
          timeoutMs: args.timeoutMs,
          signal
        });
      } else if (name === 'external_worker_run') {
        payload = await handleExternalWorkerRun(args, {
          signal,
          meta: (params?._meta && typeof params._meta === 'object') ? params._meta : null,
          onProgress: (progressToken !== undefined && progressToken !== null) ? onProgress : null
        });
      } else if (name === 'external_wait_workers') {
        payload = await handleExternalWaitWorkers(args, { signal });
      } else if (name === 'external_stop_worker') {
        payload = await handleExternalStopWorker(args);
      } else if (name === 'ui_get_worker_snapshot') {
        const sid = normalizeSafeSessionId(args.sessionId || '');
        const live = sid ? readLiveWorker(sid) : null;
        const job = sid ? backgroundJobs.get(sid) : null;
        const isLiveActive = Boolean(live && (live.status === 'running' || live.status === 'starting' || live.status === 'needs_input'));
        if (job?.done) {
          payload = attachRunId(job.result, job.runId);
        } else if ((job && !job.done) || isLiveActive) {
          payload = buildStillRunningPayload(sid, live, job, null, inputBroker.getPending(sid));
        } else {
          const disk = sid ? readDiskDetail(sid) : null;
          payload = (disk || live)
            ? normalizeDiskSessionResult(sid, disk, live)
            : { ok: false, code: 'session-not-found', error: `Session not found: ${sid}` };
        }
      } else if (name === 'ui_abort_worker') {
        const sid = normalizeSafeSessionId(args.sessionId || '');
        inputBroker.cancelInput(sid, 'aborted');
        payload = (sid && typeof service.abortWorker === 'function')
          ? service.abortWorker({ sessionId: sid })
          : { ok: false, code: 'abort-unavailable', error: 'Abort unavailable' };
      } else if (name === 'ui_resume_worker') {
        const sid = normalizeSafeSessionId(args.sessionId || '');
        if (!sid) {
          payload = { ok: false, code: 'invalid-session-id', error: 'Invalid sessionId' };
        } else {
          const disk = readDiskDetail(sid);
          const customPrompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
          const resumePrompt = customPrompt || 'The previous run was interrupted unexpectedly. Please check current progress and continue finishing the remaining work.';
          payload = await handleExternalWorkerRun({
            sessionId: sid,
            prompt: resumePrompt,
            ...(disk?.cwd ? { cwd: disk.cwd } : {}),
            ...(disk?.parentConversationId ? { conversationId: disk.parentConversationId } : {}),
            waitMs: 0,
            notifyOnComplete: true
          }, { signal, onProgress: null, meta: params?._meta || null });
        }
      } else if (name === 'ui_focus_worker') {
        const sid = normalizeSafeSessionId(args.sessionId || '');
        const cid = typeof args.childThreadId === 'string' ? args.childThreadId.trim().slice(0, 128) : '';
        if (!sid) {
          payload = { ok: false, code: 'invalid-session-id', error: 'Invalid sessionId' };
        } else {
          let focused = false;
          let lastErr = '未检测到运行中的 Powertools 窗口';
          const records = runtimeRecords(runtimeDir);
          for (const rec of records) {
            if (!rec?.port || !rec?.token) continue;
            try {
              const res = await fetchFn(`http://127.0.0.1:${rec.port}/external-worker/focus`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  authorization: `Bearer ${rec.token}`
                },
                body: JSON.stringify({ sessionId: sid, ...(cid ? { childThreadId: cid } : {}) }),
                signal: AbortSignal.timeout(2500)
              });
              const body = await res.json().catch(() => null);
              if (res.ok && body?.ok) {
                payload = body;
                focused = true;
                break;
              }
              if (body?.error) lastErr = body.error;
            } catch (err) {
              lastErr = err?.message || lastErr;
            }
          }
          if (!focused) {
            payload = { ok: false, code: 'focus-unavailable', error: lastErr };
          }
        }
      } else {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'unknown-tool', error: `Unknown tool: ${name}` }) }]
        };
      }

      const isCompactTool = name === 'external_list_workers';
      const serialized = isCompactTool ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
      const cardEnv = (clientSupportsUi && payload && typeof payload === 'object')
        ? await resolveMcpCardEnv({ dataDir })
        : null;
      const cardSpec = cardEnv
        ? buildMcpCardSpec({ toolName: name, args, payload, locale: cardEnv.locale, ui: cardEnv.ui })
        : null;
      return {
        isError: payload?.ok === false,
        content: [{ type: 'text', text: serialized }],
        ...(cardSpec ? { structuredContent: { ...payload, _cardView: cardSpec.view, _cardSpec: cardSpec } } : {})
      };
    } catch (err) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            code: err?.code || 'tool-exception',
            error: err?.message || String(err)
          }, null, 2)
        }]
      };
    }
  }

  async function dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      sendError(null, -32600, 'Invalid Request');
      return;
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (!hasId) {
      if (method === 'notifications/cancelled') {
        const reqId = params.requestId;
        const controller = inFlightRequests.get(reqId);
        if (controller) {
          try { controller.abort(new Error(params.reason || 'Cancelled by client')); } catch {}
        }
      }
      return;
    }

    if (method === 'initialize') {
      const requestedVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : '2024-11-05';
      clientSupportsUi = Boolean(params?.capabilities?.extensions?.['io.modelcontextprotocol/ui']);
      sendResult(id, {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: {},
          ...(clientSupportsUi ? { resources: {} } : {})
        },
        serverInfo: SERVER_INFO
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'resources/list') {
      sendResult(id, {
        resources: [{
          uri: MCP_APP_CARD_URI,
          name: 'External Worker Status Card',
          mimeType: MCP_APP_MIME_TYPE,
          _meta: { ui: { prefersBorder: false } }
        }]
      });
      return;
    }

    if (method === 'resources/read') {
      const uri = typeof params?.uri === 'string' ? params.uri.trim() : '';
      if (uri !== MCP_APP_CARD_URI) {
        sendError(id, -32602, `Unknown resource URI: ${uri}`);
        return;
      }
      sendResult(id, {
        contents: [{
          uri: MCP_APP_CARD_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: MCP_APP_CARD_HTML,
          _meta: { ui: { prefersBorder: false } }
        }]
      });
      return;
    }

    if (method === 'tools/list') {
      if (!clientSupportsUi) {
        sendResult(id, { tools: TOOLS });
        return;
      }
      const uiDecorated = TOOLS.map(tool => (
        tool.name === 'external_list_workers'
          || tool.name === 'external_ask'
          || tool.name === 'external_worker_run'
          || tool.name === 'external_wait_workers'
          || tool.name === 'external_stop_worker'
          ? { ...tool, _meta: { ui: { resourceUri: MCP_APP_CARD_URI } } }
          : tool
      ));
      uiDecorated.push(
        {
          name: 'ui_get_worker_snapshot',
          description: 'Internal MCP App helper to fetch bounded live status for a running external worker.',
          _meta: { ui: { visibility: ['app'] } },
          inputSchema: {
            type: 'object',
            properties: { sessionId: { type: 'string' } },
            required: ['sessionId'],
            additionalProperties: false
          }
        },
        {
          name: 'ui_abort_worker',
          description: 'Internal MCP App helper to abort a running external worker from the inline card.',
          _meta: { ui: { visibility: ['app'] } },
          inputSchema: {
            type: 'object',
            properties: { sessionId: { type: 'string' } },
            required: ['sessionId'],
            additionalProperties: false
          }
        },
        {
          name: 'ui_resume_worker',
          description: 'Internal MCP App helper to resume a disconnected (stale) external worker session from the inline card.',
          _meta: { ui: { visibility: ['app'] } },
          inputSchema: {
            type: 'object',
            properties: {
              sessionId: { type: 'string' },
              prompt: { type: 'string' }
            },
            required: ['sessionId'],
            additionalProperties: false
          }
        },
        {
          name: 'ui_focus_worker',
          description: 'Internal MCP App helper to focus a worker or child subagent thread in the Powertools drawer.',
          _meta: { ui: { visibility: ['app'] } },
          inputSchema: {
            type: 'object',
            properties: {
              sessionId: { type: 'string' },
              childThreadId: { type: 'string' }
            },
            required: ['sessionId'],
            additionalProperties: false
          }
        }
      );
      sendResult(id, { tools: uiDecorated });
      return;
    }

    if (method === 'tools/call') {
      const controller = new AbortController();
      inFlightRequests.set(id, controller);
      try {
        const toolResult = await handleToolCall(params, controller.signal);
        sendResult(id, toolResult);
      } catch (err) {
        sendResult(id, {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }) }]
        });
      } finally {
        inFlightRequests.delete(id);
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  }

  async function shutdown({ abortActive = true, graceMs = 150, settleTimeoutMs = 500 } = {}) {
    shuttingDown = true;
    clearAllBatchHeartbeats();
    inputBroker.clearAll('shutdown');
    try {
      suppressBatchesForShutdown({
        dataDir,
        sessionIds: [...backgroundJobs.keys()],
        batchIds: [...ownedBatchIds],
        now
      });
    } catch {}

    for (const controller of inFlightRequests.values()) {
      try { controller.abort(new Error('Server shutting down')); } catch {}
    }

    const activeJobs = [...backgroundJobs.values()].filter(j => !j.done);
    if (!activeJobs.length) return;

    if (graceMs > 0) {
      await settleWithin(Promise.allSettled(activeJobs.map(j => j.promise)), graceMs);
    }

    const remaining = activeJobs.filter(j => !j.done);
    if (!remaining.length) return;

    if (abortActive && typeof service.abortWorker === 'function') {
      for (const job of remaining) {
        try { service.abortWorker({ sessionId: job.sessionId }); } catch {}
      }
      await settleWithin(Promise.allSettled(remaining.map(j => j.promise)), settleTimeoutMs);
    }
  }

  return {
    serverInfo: SERVER_INFO,
    tools: TOOLS,
    backgroundJobs,
    inFlightWakes,
    handleToolCall,
    dispatchMessage,
    shutdown
  };
}

function normalizeRealPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = normalizeRealPath(fileURLToPath(import.meta.url));
    const entryPath = normalizeRealPath(process.argv[1]);
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

async function settleWithin(promise, timeoutMs) {
  let timer;
  try {
    await Promise.race([promise, new Promise(resolvePromise => {
      timer = setTimeout(resolvePromise, timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function startStdioServer() {
  const server = createExternalAgentMcpServer({
    dataDir: resolveDataDir()
  });

  const inFlightDispatches = new Set();
  let shutdownTask;

  const trackDispatch = parsed => {
    if (shutdownTask) return;
    const task = server.dispatchMessage(parsed).catch(err => {
      if (parsed && Object.hasOwn(parsed, 'id')) {
        try {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: err?.message || 'Internal error' }
          }) + '\n');
        } catch {}
      }
    });
    inFlightDispatches.add(task);
    task.finally(() => inFlightDispatches.delete(task));
    return task;
  };

  const finishStdioShutdown = () => {
    shutdownTask ??= (async () => {
      try {
        await server.shutdown({ abortActive: true, graceMs: 0, settleTimeoutMs: 3000 });
      } catch {}
      await settleWithin(Promise.allSettled([...inFlightDispatches]), 2000);
      await settleWithin(new Promise(resolvePromise => process.stdout.write('', resolvePromise)), 500);
    })().finally(() => process.exit(0));
    return shutdownTask;
  };

  process.stdout.on('error', () => {});

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        try {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          }) + '\n');
        } catch {}
        continue;
      }
      trackDispatch(parsed);
    }
  });

  process.stdin.on('end', () => {
    const trailing = buffer.trim();
    if (trailing) {
      try {
        const parsed = JSON.parse(trailing);
        trackDispatch(parsed);
      } catch {
        try {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          }) + '\n');
        } catch {}
      }
    }
    finishStdioShutdown().catch(() => {});
  });

  const handleSignal = () => { finishStdioShutdown().catch(() => {}); };
  process.once('SIGTERM', handleSignal);
  process.once('SIGINT', handleSignal);
}

if (isMainModule()) {
  startStdioServer();
}
