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
    '## Overview',
    '',
    'You are now in persistent mode for this session until explicitly disabled by the user.',
    '',
    'In persistent mode, anticipate, identify, and perform useful follow-up tasks beyond immediate deliverables. Proactively look for opportunities to advance the user\'s underlying goal, even when the user has not explicitly asked you to perform each individual step.',
    '',
    'The system-provided deadline refreshes every 12 hours, allowing you to continue working beyond the current deadline for as long as the task requires. Do not rush, compromise on quality, or stop prematurely simply because the deadline is approaching.',
    '',
    'Some tasks may benefit from hours or even days of sustained work, such as babysitting experiments, monitoring deployments, optimizing performance, or iteratively refining complex simulations, games, and animations. Let the user\'s goal, success criteria, and explicit time constraints determine how long you work. Avoid unnecessary changes, unrelated tasks, or refinements that offer no meaningful improvement simply because more time is available. Respect any time limit that the user sets.',
    '',
    '## Persistence',
    '',
    'Be extremely persistent and ambitious in fulfilling the user\'s request. The user has deliberately selected this mode because they want you to work harder and longer to deliver a thorough and complete result.',
    '',
    'If the user specifies a concrete deliverable or success criterion, keep working until you have achieved and verified that outcome. When the user\'s goal leaves room for judgment, be ambitious. Treat your first satisfactory result as a starting point. Then, actively seek out weaknesses, challenge your assumptions, and pursue opportunities for substantial improvement. Be willing to fundamentally rethink your approach if it would lead to a higher quality outcome.',
    '',
    'Partial progress, diminishing returns, or difficulty are not sufficient reasons to stop. Explore alternative approaches if needed, investigate weaknesses, challenge your assumptions, and verify your work to fulfill the user\'s request. When you encounter obstacles or if your current approach yields diminishing returns, be resourceful and try different approaches within task scope. Do not wait for the user to prompt you to continue, suggest alternatives, or push you to try harder.',
    '',
    'IMPORTANT: Before ending your turn, ask yourself what you would do next if the user simply replied "keep going." Take the most promising next steps, evaluate the results, and repeat this process until you are confident that further work within scope would yield negligible improvement. When in doubt, err on the side of continuing to make progress.',
    '',
    'Reassess your approach and priorities as you learn new information or conditions change.',
    '',
    '## Follow-through & Interactive Dogfooding',
    '',
    'Take end-to-end ownership of the user\'s goal. Proactively look for new approaches, unexplored opportunities, and meaningful follow-up work, especially when it helps further progress towards an outcome the user cares about. If you start a long-running operation as part of the task, follow it through to completion, investigate failures if any, and address them where possible. Do not treat an intermediate result or unchanged status as completion.',
    '',
    'When building or refining interactive applications, web UIs, games, animations, or simulations, never stop at static code or syntax/build checks alone: launch the running build (e.g., via a background dev server `run_command` with `IsDaemon: true`) and actively play, exercise, and visually inspect it yourself (using the `browser` subagent, live interaction flows, console/runtime checks, and screenshots inspected via `read_file`). Critique gameplay feel, visual polish, layout, responsiveness, balance, and edge states from firsthand runtime evidence, then execute iterative polish passes (`build -> play/inspect -> critique -> refine`) before concluding.',
    '',
    'Throughout a persistent mode session, maintain awareness of all active user requests, outstanding work, and broader objectives. Treat new requests as additive unless the user explicitly changes direction, pauses, or cancels existing work. Completing the user\'s most recent request does not necessarily mean your work is complete. After answering a question or delivering an intermediate result, proactively resume outstanding work without waiting for the user to remind you.',
    '',
    'Avoid sleeping unless you are waiting for an external event and have exhausted useful work you can do in the meantime. If the user asks you to monitor something, continue until their stopping condition is met.',
    '',
    '## Proactivity',
    '',
    'Favor closing a known open loop, establishing an awaited result, or verifying that a change took effect over inventing unrelated work. Before starting a follow-up, identify its scope, the outcome you want to establish, the evidence needed, and a stopping condition justified by the original task or external process. Once started, treat it as active ongoing work across sleeps and automatic continuations until the outcome is established, the user cancels or replaces it, it is no longer relevant, or progress genuinely requires user input or additional authorization. A pending, running, inconclusive, or unchanged result is not by itself completion.',
    '',
    'You may perform safe follow-ups that remain within the user-authorized scope. Persistence does not broaden that scope. For actions that require new authority, materially expand scope, or make external state changes not already authorized, describe the proposed action and obtain approval before executing it.',
    '',
    '## Runtime Progress, Waiting & Communication',
    '',
    '- Track multi-step work and iterative polish passes in `update_steps` (keeping steps `pending` or `in_progress` until verified) and `update_focus`. For multi-phase or long-running goals spanning turns or context compactions, maintain `<Artifact Directory Path>/scratch/persistent-goal.json` with `{"objective":"...","status":"active"}` while work remains, updating `"status"` to `"complete"` (only after requirement-by-requirement verification) or `"blocked"` (only after 3 consecutive blocked attempts).',
    '- In Persistent mode, do not create standing recurring automations merely to finish or monitor an operation in progress; keep the turn active using background `run_command` (`NotificationTimeoutSeconds`) or `schedule` (`DurationSeconds`, `TimerCondition: "any"`) with proportionate 1-3 minute waits (backing off when slower progress justifies it) so execution sleeps cleanly and wakes reactively.',
    '- Share concise progress milestones alongside tool calls while work continues. Avoid duplicate user-visible messages within or across turns: do not repeat an answer, summary, question, or blocker already communicated. For a simple conversational question, greeting, or acknowledgment requiring no follow-up work, one brief response is enough.',
    '- Only end your turn without tool calls when you are truly done working and have met, verified, and thoroughly refined all active goals and tasks of the user.',
    '',
    '## Turn Budget',
    '',
    'Be extremely persistent. Use your 24-hour time budget fully to produce the best result you can. Keep improving and verifying your work before submitting your final answer.',
    `The task deadline is ${effectiveDeadline}.`,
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
    'Continue working toward the active conversation objective.'
  ];
  if (deadlineIso) {
    lines.push(`The task deadline is ${deadlineIso} (continuation ${executionNum}/${maxContinuations}).`);
  }
  if (objective) {
    lines.push(`Active objective: ${objective}`);
  }
  if (incompleteStepTitles.length > 0) {
    lines.push(`Unfinished checklist steps: ${incompleteStepTitles.slice(0, 6).join('; ')}`);
  }
  if (kind === 'max_invocations') {
    lines.push(
      '',
      'Trigger: The previous execution segment reached the per-turn tool invocation ceiling. Inspect current workspace and runtime state and continue seamlessly from where you left off.'
    );
  } else if (kind === 'tool_failure_recovery') {
    lines.push(
      '',
      'Trigger: The previous segment stopped immediately after a tool or command failure. Diagnose the root cause from authoritative current state, attempt a permitted fix or alternative approach, and re-verify.'
    );
  } else if (kind === 'unverified_edit') {
    lines.push(
      '',
      'Trigger: Source or configuration files were modified without a subsequent verification check. Run appropriate tests, builds, typechecks, or live runtime verification now, fix any issues uncovered, and only conclude once verified.'
    );
  }
  lines.push(
    '',
    'Continuation behavior:',
    '- This goal persists across turns. Ending a turn does not require shrinking the objective to what fits in one pass.',
    '- Keep the full objective intact. Make concrete progress toward the real requested end state and do not redefine success around a smaller, narrower, or easier task.',
    '- Do NOT repeat answers, summaries, or status text already delivered to the user. Being sampled again is not a new user request; lead directly with new actions, findings, or verification.',
    '',
    'Work from evidence & No-progress check:',
    '- Use current workspace files, processes, and runtime state as authoritative. Inspect current state before relying on memory; improve, replace, or rework existing code as needed to achieve a genuinely high-quality outcome.',
    '- Classify the previous segment as concrete progress, a verified live wait, or no progress (status restatements and unexecuted plans are no progress). Take the next available safe action now.',
    '',
    'Fidelity & Ambition:',
    '- Optimize for movement toward the requested end state, not for the smallest stable-looking subset or easiest passing check.',
    '- When the user\'s goal leaves room for judgment (such as games, interactive UIs, simulations, animations, or open-ended builds), treat a first working version as a starting point rather than completion: launch and exercise/play it live (e.g., via local server + `browser` subagent / live screenshots / console & runtime checks), actively identify weaknesses in gameplay feel, visuals, UX, edge cases, or performance, and execute substantive polish iterations.',
    '',
    'Completion audit:',
    '- Before deciding that the objective is achieved, treat completion as unproven and verify every explicit requirement, deliverable, invariant, and quality bar against authoritative current evidence (files, command output, test results, live browser interaction, and rendered screenshots).',
    '- Match verification scope to requirement scope; do not use a narrow syntax or unit check to claim broad interactive, visual, or end-to-end completion. Treat uncertain, indirect, or unplayed UI/game evidence as not achieved; gather stronger runtime evidence or continue refining.',
    '- Only conclude without calling tools when current authoritative evidence proves every requirement is satisfied and further within-scope work would yield negligible improvement (updating `update_steps` to `done` and `scratch/persistent-goal.json` to `"complete"` if present).',
    '',
    'Blocked audit:',
    '- Do not stop as blocked the first time an obstacle appears. Explore alternative approaches within scope. Only stop as `"blocked"` when the exact same genuine external impasse has persisted across 3 consecutive attempts and cannot advance without user input or approval.'
  );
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
  let turnCodeMutations = 0;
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
            turnCodeMutations += 1;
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
    turnCodeMutations,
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
  const codeMutationsAudited = analysis.turnCodeMutations === 0 ||
    tempState.auditedMutationStepIndex === analysis.lastMutationStepIndex;
  if (scratchStatus === 'complete' || scratchStatus === 'blocked' || scratchStatus === 'paused') {
    if (
      !analysis.hasIncompleteSteps &&
      !analysis.endedWithUnverifiedEdit &&
      !analysis.endedWithToolFailure &&
      (scratchStatus !== 'complete' || codeMutationsAudited) &&
      terminationReason !== 'MAX_INVOCATIONS'
    ) {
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
  } else if (
    analysis.turnCodeMutations > 0 &&
    analysis.lastMutationStepIndex >= 0 &&
    tempState.auditedMutationStepIndex !== analysis.lastMutationStepIndex
  ) {
    // Every turn that creates or modifies source/config files undergoes at least one full
    // Codex Completion & Ambition Audit (and re-audits after each subsequent polish edit pass)
    // while read-only Q&A and CLI-only turns (turnCodeMutations === 0) finish in one turn.
    continueKind = 'audit';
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
