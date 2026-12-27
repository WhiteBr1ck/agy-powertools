import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';

export const PERSISTENT_SESSIONS_FILE = 'persistent-sessions.json';
export const PERSISTENT_GOAL_SCRATCH_FILE = 'persistent-goal.json';
export const PERSISTENT_BUDGET_MS = 24 * 60 * 60 * 1000;
export const PERSISTENT_REFRESH_MS = 12 * 60 * 60 * 1000;
export const MAX_PERSISTENT_SESSIONS = 128;
export const DEFAULT_MAX_CONTINUATIONS = 12;
export const MAX_CONSECUTIVE_EMPTY_STOPS = 3;
export const MAX_CONSECUTIVE_FAILURE_STOPS = 3;

const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}$/;
const INTERRUPTED_STREAM_RE = /^Error: The stream was interrupted/i;
const META_TOOL_NAME_RE = /(?:^|[:._/-])(?:update_focus|update_steps)$/i;
const UPDATE_STEPS_TOOL_RE = /(?:^|[:._/-])update_steps$/i;
const FILE_MUTATION_TOOL_RE = /(?:^|[:._/-])(?:edit_file|write_file|delete_file|multi_replace_file_content|replace_file_content)$/i;
const SHELL_COMMAND_TOOL_RE = /(?:^|[:._/-])run_command$/i;
const VERIFICATION_EXEC_TOOL_RE = /(?:^|[:._/-])(?:run_command|invoke_subagent|call_mcp_tool|mcp_tool|run_workflow)$/i;
const DOC_OR_SCRATCH_PATH_RE = /(?:[\\/]scratch[\\/])|(?:\.(?:md|mdx|txt)$)/i;
const BG_TASK_FAILURE_SYSMSG_RE = /\bfinished with result:[\s\S]*?(?:^|\r?\n)Command exited with code -?[1-9]\d*\b/i;
const READ_ONLY_LOOKUP_TOOL_RE = /(?:^|[:._/-])(?:read_file|view_file|view_file_outline|view_code_item|find_by_name|grep_search|list_dir|search_web|read_url_content|list_resources|read_resource|list_plugin_accounts|search_marketplace|gemini_search_docs|gemini_get_doc)$/i;
const TRANSCRIPT_TAIL_MAX_BYTES = 256 * 1024;

export function defaultPersistentDataDir(home = homedir(), env = process.env) {
  const fromEnv = String(env?.PLUGIN_DATA || env?.AGY_POWERTOOLS_DATA_DIR || '').trim();
  if (fromEnv) return resolve(fromEnv);
  return join(resolve(home), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
}

export function normalizePersistentConversationId(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim();
  if (!clean || clean.startsWith('-')) return '';
  return SAFE_CONVERSATION_ID_RE.test(clean) ? clean : '';
}

function nowValue(now) {
  if (typeof now === 'function') {
    const v = Number(now());
    return Number.isFinite(v) ? v : Date.now();
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

export function persistentSessionsPath(dataDir = defaultPersistentDataDir()) {
  return join(dataDir, PERSISTENT_SESSIONS_FILE);
}

export function resolvePersistentDeadline(entry = {}, now = Date.now) {
  const nowMs = nowValue(now);
  const startedAt = Number.isFinite(Number(entry?.startedAt)) && Number(entry.startedAt) > 0
    ? Number(entry.startedAt)
    : nowMs;
  let renewedAt = Number.isFinite(Number(entry?.renewedAt)) && Number(entry.renewedAt) > 0
    ? Number(entry.renewedAt)
    : startedAt;
  let renewed = false;
  if (nowMs - renewedAt >= PERSISTENT_REFRESH_MS) {
    renewedAt = nowMs;
    renewed = true;
  }
  const deadlineMs = renewedAt + PERSISTENT_BUDGET_MS;
  const deadlineIso = new Date(deadlineMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return { startedAt, renewedAt, deadlineMs, deadlineIso, renewed };
}

function sanitizeSessionEntry(raw, nowMs) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.enabled !== true) return null;
  const budget = resolvePersistentDeadline(raw, nowMs);
  return {
    enabled: true,
    startedAt: budget.startedAt,
    renewedAt: budget.renewedAt,
    deadlineIso: budget.deadlineIso,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : nowMs,
    lastUserStepIndex: Number.isInteger(raw.lastUserStepIndex) ? raw.lastUserStepIndex : -1,
    lastStopTurnSteps: Number.isInteger(raw.lastStopTurnSteps) && raw.lastStopTurnSteps >= 0 ? raw.lastStopTurnSteps : 0,
    lastStopStepIndex: Number.isInteger(raw.lastStopStepIndex) ? raw.lastStopStepIndex : -1,
    auditedMutationStepIndex: Number.isInteger(raw.auditedMutationStepIndex) ? raw.auditedMutationStepIndex : -1,
    consecutiveEmptyStops: Number.isInteger(raw.consecutiveEmptyStops) && raw.consecutiveEmptyStops >= 0 ? raw.consecutiveEmptyStops : 0,
    consecutiveFailureStops: Number.isInteger(raw.consecutiveFailureStops) && raw.consecutiveFailureStops >= 0 ? raw.consecutiveFailureStops : 0
  };
}

export function readPersistentSessions(dataDir = defaultPersistentDataDir(), { now = Date.now } = {}) {
  const filePath = persistentSessionsPath(dataDir);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const rawSessions = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.sessions && typeof parsed.sessions === 'object'
      ? parsed.sessions
      : {};
    const nowMs = nowValue(now);
    const entries = [];
    for (const [rawId, value] of Object.entries(rawSessions)) {
      const cid = normalizePersistentConversationId(rawId);
      if (!cid) continue;
      const clean = sanitizeSessionEntry(value, nowMs);
      if (clean) entries.push([cid, clean]);
    }
    entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
    return Object.fromEntries(entries.slice(0, MAX_PERSISTENT_SESSIONS));
  } catch {
    return {};
  }
}

function writePersistentSessionsMap(dataDir, sessionsMap) {
  const entries = Object.entries(sessionsMap || {})
    .filter(([cid, entry]) => normalizePersistentConversationId(cid) && entry?.enabled === true)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
    .slice(0, MAX_PERSISTENT_SESSIONS);
  atomicWriteJson(persistentSessionsPath(dataDir), {
    version: 1,
    sessions: Object.fromEntries(entries)
  }, { mode: 0o600 });
  return Object.fromEntries(entries);
}

export function hasActivePersistentSessions(dataDir = defaultPersistentDataDir()) {
  const sessions = readPersistentSessions(dataDir);
  return Object.keys(sessions).length > 0;
}

export function isPersistentSessionActive(dataDir, conversationId, { now = Date.now } = {}) {
  const cid = normalizePersistentConversationId(conversationId);
  if (!cid) return false;
  const sessions = readPersistentSessions(dataDir, { now });
  return Boolean(sessions[cid]?.enabled);
}

export function setPersistentSession(dataDir, conversationId, enabled, { now = Date.now } = {}) {
  const cid = normalizePersistentConversationId(conversationId);
  if (!cid) {
    throw Object.assign(new Error('无效的会话 ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  const nowMs = nowValue(now);
  const current = readPersistentSessions(dataDir, { now: nowMs });
  if (enabled === true) {
    const existing = current[cid];
    const budget = resolvePersistentDeadline(existing || { startedAt: nowMs, renewedAt: nowMs }, nowMs);
    current[cid] = {
      enabled: true,
      startedAt: existing ? budget.startedAt : nowMs,
      renewedAt: existing ? budget.renewedAt : nowMs,
      deadlineIso: budget.deadlineIso,
      updatedAt: nowMs,
      lastUserStepIndex: existing?.lastUserStepIndex ?? -1,
      lastStopTurnSteps: existing?.lastStopTurnSteps ?? 0,
      lastStopStepIndex: existing?.lastStopStepIndex ?? -1,
      auditedMutationStepIndex: existing?.auditedMutationStepIndex ?? -1,
      consecutiveEmptyStops: 0,
      consecutiveFailureStops: 0
    };
  } else {
    delete current[cid];
  }
  const saved = writePersistentSessionsMap(dataDir, current);
  return {
    ok: true,
    conversationId: cid,
    enabled: Boolean(saved[cid]?.enabled),
    deadlineIso: saved[cid]?.deadlineIso || '',
    session: saved[cid] || null,
    sessions: saved
  };
}

export function buildPersistentModePromptSection({ deadlineIso = '' } = {}) {
  const effectiveDeadline = deadlineIso || resolvePersistentDeadline({}).deadlineIso;
  return [
    '<persistent_mode>',
    'You are now in Persistent Mode for this conversation until disabled by the user.',
    `Task deadline: ${effectiveDeadline} (auto-renews every 12 hours; use your 24-hour time budget thoroughly without rushing or stopping prematurely).`,
    '',
    'Persistence & Follow-Through:',
    '- Persist until the user\'s objective is completely fulfilled and verified against authoritative current state (files, build output, passing tests, or runtime checks).',
    '- Treat your first working implementation as a starting point: verify edge cases, run relevant checks, and resolve failures within authorized scope rather than handing routine next steps back to the user.',
    '- Before ending a turn, ask yourself what you would do next if the user simply replied "keep going." If any authorized implementation, verification, or high-value in-scope follow-up remains, execute it immediately in this turn.',
    '- Work through transient errors or failed approaches by diagnosing the root cause and trying permitted alternatives. Only stop on a blocker when no authorized action can advance the task without user input or approval.',
    '',
    'Progress Tracking & Long-Running Waits:',
    '- On multi-step engineering, refactoring, debugging, or research tasks, maintain a live checklist with `update_steps` so every requirement stays `pending` or `in_progress` until verified, and mark all steps `done` only when authoritative evidence confirms completion.',
    '- For multi-phase or overnight goals that must span turn boundaries or context compactions, you may maintain `<Artifact Directory Path>/scratch/persistent-goal.json` with `{"objective":"...","status":"active"}` while work remains, updating `"status"` to `"complete"` (after requirement-by-requirement verification) or `"blocked"` (only after 3 consecutive blocked attempts).',
    '- When waiting on a long-running build, server, deployment, or external event, never busy-poll with shell `sleep` and never abandon monitoring early; use background `run_command` (`NotificationTimeoutSeconds`) or `schedule` (`DurationSeconds`, `TimerCondition: "any"`) so execution sleeps cleanly and wakes reactively.',
    '- For simple conversational questions or greetings that require no multi-step work, answer concisely in a single response without inventing unnecessary tasks.',
    '</persistent_mode>'
  ].join('\n');
}

export function buildPersistentContinuationReason({
  kind = 'audit',
  objective = '',
  incompleteStepTitles = [],
  executionNum = 1,
  maxContinuations = DEFAULT_MAX_CONTINUATIONS,
  deadlineIso = ''
} = {}) {
  const lines = [
    '[Persistent Mode Continuation]',
    'Continue working toward the active conversation objective. Do NOT repeat text, summaries, or answers already delivered to the user.'
  ];
  if (deadlineIso) {
    lines.push(`Active deadline: ${deadlineIso} (continuation ${executionNum}/${maxContinuations}).`);
  }
  if (objective) {
    lines.push(`Active objective: ${objective}`);
  }
  if (incompleteStepTitles.length > 0) {
    lines.push(`Unfinished checklist steps: ${incompleteStepTitles.slice(0, 6).join('; ')}`);
  }
  if (kind === 'max_invocations') {
    lines.push(
      'The previous execution segment reached the per-turn tool invocation ceiling. Inspect current workspace/process state and continue seamlessly from where you left off until the full objective is verified.'
    );
  } else if (kind === 'tool_failure_recovery') {
    lines.push(
      'The previous segment stopped immediately after a tool/command failure. Diagnose the root cause from current state, attempt a permitted fix or alternative approach, and re-verify. Only stop if the exact same genuine external blocker persists across 3 consecutive attempts.'
    );
  } else if (kind === 'unverified_edit') {
    lines.push(
      'Files were modified without a subsequent verification check. Verify your changes against tests, typechecks, builds, or authoritative inspection, fix any issues uncovered, and only conclude once verified.'
    );
  } else {
    lines.push(
      'Completion & Blocked Audit: Derive every explicit requirement from the objective and verify each against authoritative current evidence (files, test results, command output, runtime state). If any requirement is incomplete, weak, or unverified, execute the remaining work now (and update `update_steps` / `scratch/persistent-goal.json` when complete). Only conclude without calling tools if every requirement is already proven complete or genuinely blocked on user input.'
    );
  }
  return lines.join('\n');
}

function parseToolArgs(rawArgs) {
  if (!rawArgs) return null;
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractChecklistSteps(rawArgs) {
  const args = parseToolArgs(rawArgs);
  if (!args) return null;
  if (Array.isArray(args.steps)) return args.steps;
  if (typeof args.steps === 'string') {
    try {
      const parsed = JSON.parse(args.steps);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function unwrapStringArg(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {}
  }
  return trimmed;
}

function extractMutatedFilePath(rawArgs) {
  const args = parseToolArgs(rawArgs);
  if (!args) return '';
  for (const key of ['Path', 'TargetFile', 'path', 'target_file', 'file_path']) {
    const val = unwrapStringArg(args[key]);
    if (val) return val;
  }
  return '';
}

function readTailRecords(transcriptPath, maxBytes = TRANSCRIPT_TAIL_MAX_BYTES) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim() || !existsSync(transcriptPath)) return [];
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return [];
    const size = Number(st.size);
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const bytesRead = readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8', 0, bytesRead);
    const lines = text.split(/\r?\n/);
    if (start > 0) lines.shift();
    const records = [];
    for (const line of lines) {
      if (!line || !line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') records.push(parsed);
      } catch {}
    }
    return records;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function resolveActiveBranchSteps(records) {
  const steps = [];
  let lastIndexed = -1;
  for (const step of records) {
    if (!step || typeof step !== 'object') continue;
    const idx = step.step_index;
    if (Number.isInteger(idx) && idx >= 0) {
      while (lastIndexed >= 0 && steps[lastIndexed].step_index >= idx) {
        steps.length = lastIndexed;
        do { lastIndexed--; } while (lastIndexed >= 0 && !(Number.isInteger(steps[lastIndexed].step_index) && steps[lastIndexed].step_index >= 0));
      }
      lastIndexed = steps.length;
    }
    steps.push(step);
  }
  return steps;
}

function readScratchGoalState(artifactDirectoryPath) {
  if (typeof artifactDirectoryPath !== 'string' || !artifactDirectoryPath.trim()) return null;
  const candidates = [
    join(artifactDirectoryPath, 'scratch', PERSISTENT_GOAL_SCRATCH_FILE),
    join(dirname(dirname(artifactDirectoryPath)), 'scratch', PERSISTENT_GOAL_SCRATCH_FILE)
  ];
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const status = String(parsed.status || '').trim().toLowerCase();
      const objective = typeof parsed.objective === 'string' ? parsed.objective.trim().slice(0, 400) : '';
      if (status) return { status, objective };
    } catch {}
  }
  return null;
}

function isToolResultFailure(resultRecord, toolName = '') {
  if (!resultRecord || typeof resultRecord !== 'object') return false;
  if (resultRecord.type === 'ERROR_MESSAGE') return true;
  if (typeof resultRecord.exit_code === 'number') return resultRecord.exit_code !== 0;
  const status = String(resultRecord.status || '').trim().toLowerCase();
  if (status === 'error' || status === 'failed') return true;
  if (!SHELL_COMMAND_TOOL_RE.test(toolName)) return false;
  const content = typeof resultRecord.content === 'string' ? resultRecord.content : '';
  return /(?:^|\r?\n)Command exited with code -?[1-9]\d*\b/i.test(content);
}

function hydrateTruncatedToolCalls(step, transcriptPath, fullRecordsRef) {
  if (!Array.isArray(step?.truncated_fields) || !step.truncated_fields.includes('tool_calls')) {
    return step?.tool_calls;
  }
  if (!Number.isInteger(step.step_index) || typeof transcriptPath !== 'string' || !transcriptPath.trim()) {
    return step?.tool_calls;
  }
  if (!fullRecordsRef.loaded) {
    fullRecordsRef.loaded = true;
    const fullPath = join(dirname(transcriptPath), 'transcript_full.jsonl');
    fullRecordsRef.steps = resolveActiveBranchSteps(readTailRecords(fullPath, TRANSCRIPT_TAIL_MAX_BYTES * 2));
  }
  const match = fullRecordsRef.steps.find(item => item?.step_index === step.step_index && item?.type === 'PLANNER_RESPONSE');
  return Array.isArray(match?.tool_calls) ? match.tool_calls : step?.tool_calls;
}

export function analyzePersistentTurn({
  transcriptPath = '',
  transcriptRecords = null,
  artifactDirectoryPath = '',
  prevStopTurnSteps = 0,
  prevStopStepIndex = -1
} = {}) {
  const rawRecords = Array.isArray(transcriptRecords) ? transcriptRecords : readTailRecords(transcriptPath);
  const steps = resolveActiveBranchSteps(rawRecords);
  const fullRecordsRef = { loaded: false, steps: [] };
  let lastUserPos = -1;
  let userStepIndex = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step?.type === 'USER_INPUT' && !INTERRUPTED_STREAM_RE.test(String(step.content || ''))) {
      lastUserPos = i;
      userStepIndex = Number.isInteger(step.step_index) ? step.step_index : i;
      break;
    }
  }

  const turnSteps = lastUserPos >= 0 ? steps.slice(lastUserPos + 1) : steps;
  const hasExplicitStepIndices = turnSteps.every(s => Number.isInteger(s?.step_index) && s.step_index >= 0);
  const useStepCursor = hasExplicitStepIndices && prevStopStepIndex >= 0;
  const safePrevOffset = prevStopTurnSteps > 0 && prevStopTurnSteps <= turnSteps.length ? prevStopTurnSteps : 0;

  let turnToolCalls = 0;
  let turnActionTools = 0;
  let latestChecklist = null;
  let hasMutationSinceLastVerify = false;
  let lastMutationStepIndex = -1;
  let lastToolFailed = false;
  let deltaToolCalls = 0;
  let deltaActionTools = 0;
  let deltaSucceededTools = 0;
  let deltaFailedTools = 0;
  let deltaHasActivity = false;

  for (let i = 0; i < turnSteps.length; i++) {
    const step = turnSteps[i];
    const stepCursor = Number.isInteger(step?.step_index) && step.step_index >= 0
      ? step.step_index
      : (userStepIndex >= 0 ? userStepIndex + 1 + i : i);
    const inDelta = useStepCursor ? step.step_index > prevStopStepIndex : i >= safePrevOffset;
    if (step?.type === 'PLANNER_RESPONSE') {
      const text = typeof step.content === 'string' ? step.content.trim() : '';
      if (inDelta && text) deltaHasActivity = true;
      const hydratedCalls = hydrateTruncatedToolCalls(step, transcriptPath, fullRecordsRef);
      const calls = Array.isArray(hydratedCalls) ? hydratedCalls : [];
      for (let c = 0; c < calls.length; c++) {
        const call = calls[c] || {};
        const name = String(call.name || call.toolName || call.tool_name || '').trim();
        if (!name) continue;
        const rawCallArgs = call.arguments ?? call.args ?? call.input;
        if (UPDATE_STEPS_TOOL_RE.test(name)) {
          const parsedSteps = extractChecklistSteps(rawCallArgs);
          if (parsedSteps) latestChecklist = parsedSteps;
        }
        if (META_TOOL_NAME_RE.test(name)) continue;

        turnToolCalls += 1;
        const isActionTool = !READ_ONLY_LOOKUP_TOOL_RE.test(name);
        if (isActionTool) turnActionTools += 1;
        const resultRecord = turnSteps[i + 1 + c];
        const hasResult = Boolean(resultRecord && ['GENERIC', 'ERROR_MESSAGE'].includes(resultRecord.type));
        const failed = hasResult ? isToolResultFailure(resultRecord, name) : false;
        lastToolFailed = failed;

        if (FILE_MUTATION_TOOL_RE.test(name) && !failed) {
          const mutatedPath = extractMutatedFilePath(rawCallArgs);
          if (!mutatedPath || !DOC_OR_SCRATCH_PATH_RE.test(mutatedPath)) {
            hasMutationSinceLastVerify = true;
            lastMutationStepIndex = stepCursor;
          }
        } else if (VERIFICATION_EXEC_TOOL_RE.test(name)) {
          hasMutationSinceLastVerify = false;
        }

        if (inDelta) {
          deltaToolCalls += 1;
          if (isActionTool) deltaActionTools += 1;
          deltaHasActivity = true;
          if (failed) deltaFailedTools += 1;
          else deltaSucceededTools += 1;
        }
      }
    } else if (step?.type === 'SYSTEM_MESSAGE') {
      const sysText = typeof step.content === 'string' ? step.content : '';
      if (BG_TASK_FAILURE_SYSMSG_RE.test(sysText)) {
        lastToolFailed = true;
        if (inDelta) {
          deltaToolCalls += 1;
          deltaFailedTools += 1;
        }
      }
    } else if (inDelta && step?.type === 'ERROR_MESSAGE') {
      lastToolFailed = true;
      deltaFailedTools += 1;
    }
  }

  const incompleteStepTitles = Array.isArray(latestChecklist)
    ? latestChecklist
        .filter(item => item && ['pending', 'in_progress'].includes(String(item.status || '').trim().toLowerCase()))
        .map(item => String(item.title || '').trim())
        .filter(Boolean)
    : [];

  const scratchGoal = readScratchGoalState(artifactDirectoryPath);
  const lastTurnStep = turnSteps.at(-1);
  const lastStepIndex = hasExplicitStepIndices && lastTurnStep
    ? lastTurnStep.step_index
    : (userStepIndex >= 0 ? userStepIndex + turnSteps.length : turnSteps.length - 1);

  return {
    userStepIndex,
    totalTurnSteps: turnSteps.length,
    lastStepIndex,
    turnToolCalls,
    turnActionTools,
    incompleteStepTitles,
    hasIncompleteSteps: incompleteStepTitles.length > 0,
    endedWithUnverifiedEdit: hasMutationSinceLastVerify,
    lastMutationStepIndex,
    endedWithToolFailure: lastToolFailed,
    deltaToolCalls,
    deltaActionTools,
    deltaSucceededTools,
    deltaFailedTools,
    deltaHasActivity,
    scratchGoal
  };
}

function readPersistentFeatureFlags(dataDir, settingsStore = null) {
  if (settingsStore && typeof settingsStore.get === 'function') {
    const cur = settingsStore.get();
    return {
      enabled: cur?.enabled !== false,
      composerPersistentSwitch: cur?.composerPersistentSwitch !== false
    };
  }
  for (const name of ['settings.json', 'settings.json.bak']) {
    const filePath = join(dataDir, name);
    if (!existsSync(filePath)) continue;
    try {
      const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          enabled: parsed.enabled !== false,
          composerPersistentSwitch: parsed.composerPersistentSwitch !== false
        };
      }
    } catch {
      continue;
    }
  }
  return { enabled: true, composerPersistentSwitch: true };
}

export function evaluatePersistentStop(payload = {}, {
  dataDir = defaultPersistentDataDir(),
  settingsStore = null,
  transcriptRecords = null,
  maxContinuations = DEFAULT_MAX_CONTINUATIONS,
  now = Date.now
} = {}) {
  if (!payload || typeof payload !== 'object') return {};

  let flags;
  try {
    flags = readPersistentFeatureFlags(dataDir, settingsStore);
  } catch {
    return {};
  }
  if (!flags.enabled || !flags.composerPersistentSwitch) return {};

  const rawConvId = typeof payload.conversationId === 'string' && payload.conversationId.trim()
    ? payload.conversationId
    : (typeof payload.conversation_id === 'string' && payload.conversation_id.trim() ? payload.conversation_id : '');
  const conversationId = normalizePersistentConversationId(rawConvId);
  if (!conversationId) return {};

  const nowMs = nowValue(now);
  const sessions = readPersistentSessions(dataDir, { now: nowMs });
  const session = sessions[conversationId];
  if (!session || session.enabled !== true) return {};

  // Respect background tasks, subagents, and schedule timers so reactive wakeup sleeps cleanly.
  if (payload.fullyIdle === false) return {};

  // Stop immediately on errors, user cancellation, or host token/continuation limits.
  if (typeof payload.error === 'string' && payload.error.trim()) return {};
  const terminationReason = String(payload.terminationReason || '').trim().toUpperCase();
  if (terminationReason !== 'NO_TOOL_CALL' && terminationReason !== 'MAX_INVOCATIONS') {
    return {};
  }

  const executionNum = Number.isInteger(payload.executionNum) && payload.executionNum >= 0
    ? payload.executionNum
    : 0;
  if (executionNum >= maxContinuations) return {};

  const budget = resolvePersistentDeadline(session, nowMs);
  const tempState = { ...session, renewedAt: budget.renewedAt, deadlineIso: budget.deadlineIso, updatedAt: nowMs };

  const prevAnalysis = analyzePersistentTurn({
    transcriptPath: payload.transcriptPath || '',
    transcriptRecords,
    artifactDirectoryPath: payload.artifactDirectoryPath || '',
    prevStopTurnSteps: 0,
    prevStopStepIndex: -1
  });
  const isNewUserTurn = executionNum === 0 || (
    prevAnalysis.userStepIndex >= 0 && prevAnalysis.userStepIndex !== session.lastUserStepIndex
  );
  const prevOffset = isNewUserTurn ? 0 : session.lastStopTurnSteps;
  const prevStepCursor = isNewUserTurn ? -1 : session.lastStopStepIndex;

  const analysis = (prevOffset > 0 || prevStepCursor >= 0)
    ? analyzePersistentTurn({
        transcriptPath: payload.transcriptPath || '',
        transcriptRecords,
        artifactDirectoryPath: payload.artifactDirectoryPath || '',
        prevStopTurnSteps: prevOffset,
        prevStopStepIndex: prevStepCursor
      })
    : prevAnalysis;

  let consecutiveEmptyStops = isNewUserTurn ? 0 : session.consecutiveEmptyStops;
  let consecutiveFailureStops = isNewUserTurn ? 0 : session.consecutiveFailureStops;

  if (!isNewUserTurn) {
    if (!analysis.deltaHasActivity && analysis.deltaToolCalls === 0) {
      consecutiveEmptyStops += 1;
    } else {
      consecutiveEmptyStops = 0;
    }
  }
  if (analysis.deltaToolCalls > 0) {
    if (analysis.deltaSucceededTools > 0) {
      consecutiveFailureStops = 0;
    } else if (analysis.deltaFailedTools > 0) {
      consecutiveFailureStops += 1;
    }
  }

  if (isNewUserTurn) {
    tempState.auditedMutationStepIndex = -1;
  }
  tempState.lastUserStepIndex = analysis.userStepIndex >= 0 ? analysis.userStepIndex : session.lastUserStepIndex;
  tempState.lastStopTurnSteps = analysis.totalTurnSteps;
  tempState.lastStopStepIndex = analysis.lastStepIndex;
  tempState.consecutiveEmptyStops = consecutiveEmptyStops;
  tempState.consecutiveFailureStops = consecutiveFailureStops;

  const persistRuntime = () => {
    sessions[conversationId] = tempState;
    try { writePersistentSessionsMap(dataDir, sessions); } catch {}
  };

  // Codex 3-strike circuit breakers: prevent infinite empty or failing loops.
  if (consecutiveEmptyStops >= MAX_CONSECUTIVE_EMPTY_STOPS) {
    persistRuntime();
    return {};
  }
  if (consecutiveFailureStops >= MAX_CONSECUTIVE_FAILURE_STOPS) {
    persistRuntime();
    return {};
  }

  const scratchStatus = analysis.scratchGoal?.status || '';
  const scratchObjective = analysis.scratchGoal?.objective || '';
  if (scratchStatus === 'complete' || scratchStatus === 'blocked' || scratchStatus === 'paused') {
    if (!analysis.hasIncompleteSteps && !analysis.endedWithUnverifiedEdit && !analysis.endedWithToolFailure && terminationReason !== 'MAX_INVOCATIONS') {
      persistRuntime();
      return {};
    }
  }

  let continueKind = '';
  if (terminationReason === 'MAX_INVOCATIONS') {
    continueKind = 'max_invocations';
  } else if (analysis.hasIncompleteSteps) {
    continueKind = 'audit';
  } else if (scratchStatus === 'active') {
    continueKind = 'audit';
  } else if (analysis.endedWithToolFailure) {
    continueKind = 'tool_failure_recovery';
  } else if (
    analysis.endedWithUnverifiedEdit &&
    analysis.lastMutationStepIndex >= 0 &&
    tempState.auditedMutationStepIndex !== analysis.lastMutationStepIndex
  ) {
    continueKind = 'unverified_edit';
    tempState.auditedMutationStepIndex = analysis.lastMutationStepIndex;
  }

  persistRuntime();
  if (!continueKind) return {};

  return {
    decision: 'continue',
    reason: buildPersistentContinuationReason({
      kind: continueKind,
      objective: scratchObjective,
      incompleteStepTitles: analysis.incompleteStepTitles,
      executionNum: executionNum + 1,
      maxContinuations,
      deadlineIso: budget.deadlineIso
    })
  };
}
