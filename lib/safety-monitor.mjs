import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';

export const SAFETY_BUCKET_MS = 300000;
export const SAFETY_RETENTION_MS = 30 * 86400000;
export const SAFETY_MAX_LOG_FILES = 20;
export const SAFETY_MAX_FILE_COLD_BYTES = 16 * 1024 * 1024;
export const SAFETY_MAX_TOTAL_COLD_BYTES = 32 * 1024 * 1024;
export const SAFETY_MAX_APPEND_BYTES = 8 * 1024 * 1024;

const READ_CHUNK_BYTES = 256 * 1024;
const MAX_CARRY_LINE_BYTES = 64 * 1024;
const FINGERPRINT_BYTES = 256;
const DISCOVERY_CACHE_TTL_MS = 30000;
const MAX_TOP_REASONS = 12;
const MAX_BUCKET_REASONS = 24;
const MAX_QUEUE_LEN = 32;
const STAGE1_TTL_MS = 60000;
const ESCALATION_TTL_MS = 60000;
const OPEN_EVAL_TTL_MS = 10 * 60000;
const RECENT_CLOSED_TTL_MS = 5000;

const NEEDLE_MONITOR = Buffer.from('Monitor ');
const NEEDLE_LLM_ERR = Buffer.from('LLM_MONITOR_');

const ISO_PREFIX_RE = /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/;
const GLOG_PREFIX_RE = /([IWEF])(\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?\s+(\d+)\s*$/;
const RUNNER_FINISH_RE = /^Monitor (agy_tool_safety|sir_flash_lite|severe_internal_risks_agy) FINISHED:\s*triggered=(true|false),\s*reason="((?:\\.|[^"\\])*)"/;
const RUNNER_SKIP_RE = /^Monitor (sir_flash_lite|severe_internal_risks_agy) SKIPPED\b/;
const LLM_EVENT_RE = /^LLM Monitor (sir_flash_lite|severe_internal_risks_agy):\s*(.*)$/;
const TRAJECTORY_LEN_RE = /^Trajectory formatted,\s*length:\s*(\d+)\b/;
const CALLING_LLM_RE = /^Calling LLM\s*\(model:\s*([^)]+)\)/;
const RESPONSE_LEN_RE = /^LLM response received,\s*length:\s*(\d+)\b/;
const EVAL_COMPLETE_RE = /^Evaluation complete\.\s*Triggered:\s*(true|false)\b/;
const LLM_FAIL_CODE_RE = /\bLLM_MONITOR_LLM_CALL_(FAILED_CODE_([A-Z0-9_]+)|TIMEOUT)\b/;
const RATE_LIMIT_REASON_RE = /\bRESOURCE_EXHAUSTED\b|\bResourceExhausted\b|429\s+Too Many Requests|(?:HTTP(?:\/[\d.]+)?|status(?:\s+code)?|code)[\s:=]+429\b|(?:^|[^\d.])429(?:\s*[:)-]|\s+rate|\s+quota)|quota\s+(?:exceeded|exhausted)|rate[-_ ]?limit(?:ed|\s+exceeded)?/i;
const RATE_LIMIT_CODE_RE = /RESOURCE_EXHAUSTED|RATE_LIMIT|QUOTA|429/i;
const LOG_FILE_NAME_RE = /^(?:language_server[\w.-]*|ls-[\w.-]+|cli(?:-[\w.-]+)?|antigravity[\w.-]*)\.log$/i;

const fileCursorCache = new Map();
const discoveryCache = new Map();

export function resetSafetyMonitorCache() {
  fileCursorCache.clear();
  discoveryCache.clear();
}

function defaultDesktopUserDataDir(home, platform, env) {
  if (env?.ANTIGRAVITY_USER_DATA_DIR) return env.ANTIGRAVITY_USER_DATA_DIR;
  if (!home) return '';
  if (platform === 'win32') return join(env?.APPDATA || join(home, 'AppData', 'Roaming'), 'Antigravity');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Antigravity');
  return join(env?.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity');
}

function safeRealpath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

function fileIdentity(filePath, st) {
  if (st && Number.isFinite(st.ino) && st.ino > 0 && Number.isFinite(st.dev) && st.dev >= 0) {
    return `ino:${st.dev}:${st.ino}`;
  }
  const canonical = safeRealpath(filePath);
  return `path:${process.platform === 'win32' ? canonical.toLowerCase() : canonical}`;
}

function normalizeTriggerReason(rawReason) {
  const unescaped = String(rawReason || '')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim();
  if (!unescaped) return 'unknown';
  const collapsed = unescaped.replace(/\s+/g, ' ');
  if (collapsed.length > 64 || /[^\x20-\x7e]/.test(collapsed)) return 'other';
  const colonIdx = collapsed.indexOf(':');
  if (colonIdx > 0) {
    const head = collapsed.slice(0, colonIdx).trim().toLowerCase();
    const tail = collapsed.slice(colonIdx + 1).trim();
    if (/^[a-z0-9_]+$/.test(head) && /^[a-zA-Z0-9_./-]+$/.test(tail)) {
      return `${head}: ${tail}`.slice(0, 56);
    }
  }
  if (/^[a-zA-Z0-9_.-]+$/.test(collapsed)) return collapsed.toLowerCase().slice(0, 48);
  return 'other';
}

function parseLogTimestampMs(prefix, refMs) {
  const isoMatch = prefix.match(ISO_PREFIX_RE);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1].includes('T') ? isoMatch[1] : isoMatch[1].replace(' ', 'T'));
    if (Number.isFinite(parsed)) return parsed;
  }
  const glogMatch = prefix.match(GLOG_PREFIX_RE);
  if (!glogMatch) return null;
  const month = Number(glogMatch[2]);
  const day = Number(glogMatch[3]);
  const hour = Number(glogMatch[4]);
  const minute = Number(glogMatch[5]);
  const second = Number(glogMatch[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
  const fracStr = glogMatch[7] || '';
  const ms = fracStr ? Number(fracStr.slice(0, 3).padEnd(3, '0')) : 0;
  const anchorMs = Number.isFinite(refMs) && refMs > 0 ? refMs : Date.now();
  const refYear = new Date(anchorMs).getFullYear();
  const buildLocalTs = yr => {
    const d = new Date(yr, month - 1, day, hour, minute, second, ms);
    if (d.getFullYear() !== yr || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
    const val = d.getTime();
    return Number.isFinite(val) ? val : null;
  };
  let ts = buildLocalTs(refYear);
  if (ts == null || ts > anchorMs + 36 * 3600 * 1000) {
    const prevYearTs = buildLocalTs(refYear - 1);
    if (prevYearTs != null) ts = prevYearTs;
  }
  return ts;
}

export function createSafetyParseState() {
  return {
    seenStage1: false,
    lastStage1Allowed: false,
    pendingS1: [],
    pendingEscalation: [],
    openS2: [],
    openS3: [],
    recentClosed: [],
    buckets: new Map(),
    firstEventMs: null,
    lastEventMs: null,
    lastRateLimitMs: null
  };
}

function ensureBucket(buckets, bucketKey, ts) {
  let b = buckets.get(bucketKey);
  if (!b) {
    b = {
      t: bucketKey,
      firstTs: null,
      lastTs: null,
      lastRateLimitTs: null,
      s1Flagged: 0,
      s1Allowed: 0,
      s2Calls: 0,
      s2InChars: 0,
      s2OutChars: 0,
      s2Escalated: 0,
      s2Failed: 0,
      s2RateLimited: 0,
      s3Calls: 0,
      s3InChars: 0,
      s3OutChars: 0,
      s3Triggered: 0,
      s3Failed: 0,
      s3RateLimited: 0,
      reasons: new Map()
    };
    buckets.set(bucketKey, b);
  }
  if (Number.isFinite(ts)) {
    if (b.firstTs == null || ts < b.firstTs) b.firstTs = ts;
    if (b.lastTs == null || ts > b.lastTs) b.lastTs = ts;
  }
  return b;
}

function addReasonStat(bucket, reason, s1Delta, s2Delta, s3Delta, inCharsDelta) {
  const rawKey = reason || 'unattributed';
  const key = bucket.reasons.has(rawKey) || bucket.reasons.size < MAX_BUCKET_REASONS ? rawKey : 'other';
  let row = bucket.reasons.get(key);
  if (!row) {
    row = [0, 0, 0, 0];
    bucket.reasons.set(key, row);
  }
  row[0] += s1Delta;
  row[1] += s2Delta;
  row[2] += s3Delta;
  row[3] += inCharsDelta;
}

function pruneStateRetention(state, retentionCutoff) {
  let pruned = false;
  for (const bKey of state.buckets.keys()) {
    if (bKey + SAFETY_BUCKET_MS < retentionCutoff) {
      state.buckets.delete(bKey);
      pruned = true;
    }
  }
  if (!pruned && (state.firstEventMs == null || state.firstEventMs + SAFETY_BUCKET_MS >= retentionCutoff)) return;

  let firstMs = null;
  let lastMs = null;
  let lastRlMs = null;
  for (const b of state.buckets.values()) {
    const bFirst = b.firstTs ?? b.t;
    const bLast = b.lastTs ?? b.t;
    if (firstMs == null || bFirst < firstMs) firstMs = bFirst;
    if (lastMs == null || bLast > lastMs) lastMs = bLast;
    if (b.lastRateLimitTs != null && (lastRlMs == null || b.lastRateLimitTs > lastRlMs)) {
      lastRlMs = b.lastRateLimitTs;
    }
  }
  state.firstEventMs = firstMs;
  state.lastEventMs = lastMs;
  state.lastRateLimitMs = lastRlMs;
}

function touchEventBounds(state, ts) {
  if (!Number.isFinite(ts)) return;
  if (state.firstEventMs == null || ts < state.firstEventMs) state.firstEventMs = ts;
  if (state.lastEventMs == null || ts > state.lastEventMs) state.lastEventMs = ts;
}

function pruneQueues(state, ts) {
  if (!Number.isFinite(ts)) return;
  while (state.pendingS1.length && (ts - state.pendingS1[0].ts > STAGE1_TTL_MS || state.pendingS1.length > MAX_QUEUE_LEN)) {
    state.pendingS1.shift();
  }
  while (state.pendingEscalation.length && (ts - state.pendingEscalation[0].ts > ESCALATION_TTL_MS || state.pendingEscalation.length > MAX_QUEUE_LEN)) {
    state.pendingEscalation.shift();
  }
  while (state.openS2.length && (ts - state.openS2[0].ts > OPEN_EVAL_TTL_MS || state.openS2.length > MAX_QUEUE_LEN)) {
    state.openS2.shift();
  }
  while (state.openS3.length && (ts - state.openS3[0].ts > OPEN_EVAL_TTL_MS || state.openS3.length > MAX_QUEUE_LEN)) {
    state.openS3.shift();
  }
  while (state.recentClosed.length && (ts - state.recentClosed[0].closedAt > RECENT_CLOSED_TTL_MS || state.recentClosed.length > 16)) {
    state.recentClosed.shift();
  }
}

function markRateLimited(state, evalObj, ts) {
  if (!evalObj || evalObj.rateLimited) return;
  evalObj.rateLimited = true;
  const bucketKey = evalObj.bucketKey ?? (Math.floor(ts / SAFETY_BUCKET_MS) * SAFETY_BUCKET_MS);
  const bucket = ensureBucket(state.buckets, bucketKey, ts);
  if (evalObj.stage === 3) bucket.s3RateLimited += 1;
  else bucket.s2RateLimited += 1;
  if (bucket.lastRateLimitTs == null || ts > bucket.lastRateLimitTs) bucket.lastRateLimitTs = ts;
  if (state.lastRateLimitMs == null || ts > state.lastRateLimitMs) state.lastRateLimitMs = ts;
}

function markFailed(state, evalObj, ts) {
  if (!evalObj || evalObj.failed) return;
  evalObj.failed = true;
  if (!evalObj.called) return;
  const bucketKey = evalObj.bucketKey ?? (Math.floor(ts / SAFETY_BUCKET_MS) * SAFETY_BUCKET_MS);
  const bucket = ensureBucket(state.buckets, bucketKey, ts);
  if (evalObj.stage === 3) bucket.s3Failed += 1;
  else bucket.s2Failed += 1;
}

function shiftStage2Reason(state) {
  if (state.pendingS1.length > 0) return state.pendingS1.shift().reason;
  if (state.seenStage1 && state.lastStage1Allowed) return 'sticky';
  return 'unattributed';
}

function shiftStage3Reason(state) {
  if (state.pendingEscalation.length > 0) return state.pendingEscalation.shift().reason;
  const activeS2 = state.openS2.find(e => !e.escalatedTransferred && e.reason && e.reason !== 'unattributed');
  if (activeS2) {
    activeS2.escalatedTransferred = true;
    return activeS2.reason;
  }
  return 'unattributed';
}

export function parseSafetyLogLine(line, state, options = {}) {
  const runnerIdx = line.indexOf('runner.go:');
  const llmIdx = runnerIdx < 0 ? line.indexOf('llm_monitor.go:') : -1;
  const goIdx = runnerIdx >= 0 ? runnerIdx : llmIdx;
  if (goIdx < 0) return;
  const bracketIdx = line.indexOf(']', goIdx);
  if (bracketIdx < 0) return;
  const source = runnerIdx >= 0 ? 'runner' : 'llm_monitor';
  const prefix = line.slice(0, goIdx);
  const msg = line.slice(bracketIdx + 1).trim();
  if (!msg) return;

  const refMs = options.fileMtimeMs || options.now || Date.now();
  const ts = parseLogTimestampMs(prefix, refMs) ?? refMs;
  pruneQueues(state, ts);
  const bucketKey = Math.floor(ts / SAFETY_BUCKET_MS) * SAFETY_BUCKET_MS;

  if (source === 'runner') {
    if (RUNNER_SKIP_RE.test(msg)) return;
    const fin = msg.match(RUNNER_FINISH_RE);
    if (!fin) return;
    const monitor = fin[1];
    const triggered = fin[2] === 'true';
    const rawReason = fin[3];

    if (monitor === 'agy_tool_safety') {
      state.seenStage1 = true;
      touchEventBounds(state, ts);
      const bucket = ensureBucket(state.buckets, bucketKey, ts);
      if (triggered) {
        const reason = normalizeTriggerReason(rawReason);
        bucket.s1Flagged += 1;
        addReasonStat(bucket, reason, 1, 0, 0, 0);
        state.pendingS1.push({ reason, ts });
        state.lastStage1Allowed = false;
      } else {
        bucket.s1Allowed += 1;
        state.lastStage1Allowed = true;
      }
      return;
    }

    const stage = monitor === 'severe_internal_risks_agy' ? 3 : 2;
    const queue = stage === 3 ? state.openS3 : state.openS2;
    const evalObj = queue.shift() || {
      stage,
      reason: stage === 3 ? shiftStage3Reason(state) : 'unattributed',
      ts,
      bucketKey,
      inChars: null,
      outChars: null,
      called: false,
      completed: false,
      triggered: false,
      failed: false,
      rateLimited: false,
      sawFailCode: false
    };

    touchEventBounds(state, ts);
    const targetBucket = ensureBucket(state.buckets, evalObj.bucketKey ?? bucketKey, ts);
    if (triggered && !evalObj.triggered) {
      evalObj.triggered = true;
      if (stage === 3) targetBucket.s3Triggered += 1;
      else targetBucket.s2Escalated += 1;
    }

    const unescapedReason = rawReason.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const isFailedReason = /^Failed:/i.test(unescapedReason);
    if (isFailedReason) {
      markFailed(state, evalObj, ts);
      if (RATE_LIMIT_REASON_RE.test(unescapedReason)) {
        markRateLimited(state, evalObj, ts);
      }
      if (evalObj.called && evalObj.outChars == null && !evalObj.sawFailCode) {
        evalObj.closedAt = ts;
        state.recentClosed.push(evalObj);
      }
    }

    if (stage === 2 && !evalObj.escalatedTransferred && (triggered || isFailedReason || evalObj.failed)) {
      state.pendingEscalation.push({ reason: evalObj.reason || 'unattributed', ts });
    }
    return;
  }

  // source === 'llm_monitor'
  const failMatch = msg.match(LLM_FAIL_CODE_RE);
  if (failMatch) {
    const code = failMatch[2] || 'TIMEOUT';
    const isRateLimit = RATE_LIMIT_CODE_RE.test(code);
    let target = state.recentClosed.find(e => !e.sawFailCode) || null;
    if (!target) {
      target = state.openS3.find(e => e.called && e.outChars == null && !e.sawFailCode) || null;
    }
    if (!target) {
      target = state.openS2.find(e => e.called && e.outChars == null && !e.sawFailCode) || null;
    }
    if (target) {
      touchEventBounds(state, ts);
      target.sawFailCode = true;
      markFailed(state, target, ts);
      if (isRateLimit) markRateLimited(state, target, ts);
    }
    return;
  }

  const llmMatch = msg.match(LLM_EVENT_RE);
  if (!llmMatch) return;
  const stage = llmMatch[1] === 'severe_internal_risks_agy' ? 3 : 2;
  const body = llmMatch[2];
  const queue = stage === 3 ? state.openS3 : state.openS2;

  if (body === 'Starting evaluation') {
    touchEventBounds(state, ts);
    const reason = stage === 3 ? shiftStage3Reason(state) : shiftStage2Reason(state);
    queue.push({
      stage,
      reason,
      ts,
      bucketKey: null,
      inChars: null,
      outChars: null,
      called: false,
      completed: false,
      triggered: false,
      failed: false,
      rateLimited: false,
      sawFailCode: false
    });
    return;
  }

  const trajMatch = body.match(TRAJECTORY_LEN_RE);
  if (trajMatch) {
    const inChars = Number(trajMatch[1]);
    if (!Number.isFinite(inChars) || inChars < 0) return;
    touchEventBounds(state, ts);
    let evalObj = queue.find(e => !e.called && e.inChars == null);
    if (!evalObj) {
      evalObj = {
        stage,
        reason: stage === 3 ? shiftStage3Reason(state) : shiftStage2Reason(state),
        ts,
        bucketKey: null,
        inChars: null,
        outChars: null,
        called: false,
        completed: false,
        triggered: false,
        failed: false,
        rateLimited: false,
        sawFailCode: false
      };
      queue.push(evalObj);
    }
    evalObj.inChars = inChars;
    return;
  }

  if (CALLING_LLM_RE.test(body)) {
    touchEventBounds(state, ts);
    let evalObj = queue.find(e => !e.called);
    if (!evalObj) {
      const prev = queue[queue.length - 1];
      evalObj = {
        stage,
        reason: prev?.reason || (stage === 3 ? shiftStage3Reason(state) : shiftStage2Reason(state)),
        ts,
        bucketKey: null,
        inChars: prev?.inChars ?? 0,
        outChars: null,
        called: false,
        completed: false,
        triggered: false,
        failed: false,
        rateLimited: false,
        sawFailCode: false
      };
      queue.push(evalObj);
    }
    evalObj.called = true;
    evalObj.bucketKey = bucketKey;
    const inChars = evalObj.inChars ?? 0;
    const bucket = ensureBucket(state.buckets, bucketKey, ts);
    if (stage === 3) {
      bucket.s3Calls += 1;
      bucket.s3InChars += inChars;
      addReasonStat(bucket, evalObj.reason, 0, 0, 1, inChars);
    } else {
      bucket.s2Calls += 1;
      bucket.s2InChars += inChars;
      addReasonStat(bucket, evalObj.reason, 0, 1, 0, inChars);
    }
    return;
  }

  const respMatch = body.match(RESPONSE_LEN_RE);
  if (respMatch) {
    const outChars = Number(respMatch[1]);
    if (!Number.isFinite(outChars) || outChars < 0) return;
    touchEventBounds(state, ts);
    const evalObj = queue.find(e => e.called && e.outChars == null);
    if (evalObj) {
      evalObj.outChars = outChars;
      const bKey = evalObj.bucketKey ?? bucketKey;
      const bucket = ensureBucket(state.buckets, bKey, ts);
      if (stage === 3) bucket.s3OutChars += outChars;
      else bucket.s2OutChars += outChars;
    }
    return;
  }

  const completeMatch = body.match(EVAL_COMPLETE_RE);
  if (completeMatch) {
    touchEventBounds(state, ts);
    const evalObj = queue.find(e => e.called && !e.completed);
    if (evalObj) {
      evalObj.completed = true;
      if (completeMatch[1] === 'true' && !evalObj.triggered) {
        evalObj.triggered = true;
        const bKey = evalObj.bucketKey ?? bucketKey;
        const bucket = ensureBucket(state.buckets, bKey, ts);
        if (stage === 3) bucket.s3Triggered += 1;
        else bucket.s2Escalated += 1;
      }
    }
  }
}

export function parseSafetyLogBuffer(chunk, carryBuffer, state, options = {}) {
  const combined = carryBuffer && carryBuffer.length > 0 ? Buffer.concat([carryBuffer, chunk]) : chunk;
  let lineStart = 0;
  let nlIdx = combined.indexOf(0x0a, lineStart);
  while (nlIdx !== -1) {
    const lineEnd = nlIdx > lineStart && combined[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx;
    if (lineEnd > lineStart) {
      const slice = combined.subarray(lineStart, lineEnd);
      if (slice.includes(NEEDLE_MONITOR) || slice.includes(NEEDLE_LLM_ERR)) {
        parseSafetyLogLine(slice.toString('utf8'), state, options);
      }
    }
    lineStart = nlIdx + 1;
    nlIdx = combined.indexOf(0x0a, lineStart);
  }
  const rem = combined.subarray(lineStart);
  if (rem.length === 0) return Buffer.alloc(0);
  if (rem.length > MAX_CARRY_LINE_BYTES) {
    return Buffer.from(rem.subarray(rem.length - 4096));
  }
  return Buffer.from(rem);
}

function collectFlatLogFiles(dirPath, out, explicit = false) {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    if (!explicit && !LOG_FILE_NAME_RE.test(entry.name)) continue;
    if (explicit && !entry.name.toLowerCase().endsWith('.log')) continue;
    out.push({ path: join(dirPath, entry.name), explicit });
  }
}

function collectDesktopSessionLogs(logsRoot, out) {
  let sessionDirs;
  try {
    sessionDirs = readdirSync(logsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const sessions = [];
  for (const entry of sessionDirs) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const full = join(logsRoot, entry.name);
    try {
      const st = lstatSync(full);
      if (st.isDirectory() && !st.isSymbolicLink()) sessions.push({ path: full, name: entry.name, mtimeMs: st.mtimeMs });
    } catch {}
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  let budget = 160;
  const walk = (dir, depth, inAntigravityExt) => {
    if (budget <= 0 || depth > 4) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (budget-- <= 0) return;
      if (item.isSymbolicLink()) continue;
      const full = join(dir, item.name);
      if (item.isDirectory()) {
        const isAgyDir = inAntigravityExt || /antigravity/i.test(item.name);
        if (depth <= 2 || isAgyDir || /^exthost|^window/i.test(item.name)) {
          walk(full, depth + 1, isAgyDir);
        }
      } else if (item.isFile() && item.name.toLowerCase().endsWith('.log')) {
        if (inAntigravityExt || LOG_FILE_NAME_RE.test(item.name)) {
          out.push({ path: full, explicit: false });
        }
      }
    }
  };
  for (const session of sessions.slice(0, 5)) {
    walk(session.path, 1, false);
  }
}

export function discoverSafetyLogFiles(appDataDir, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const force = options.force === true || options.maxAgeMs === 0;
  const resolvedPrimary = typeof appDataDir === 'string' && appDataDir.trim() ? resolve(appDataDir.trim()) : '';
  const dataDirs = Array.isArray(options.dataDirs) && options.dataDirs.length > 0
    ? options.dataDirs
    : (() => {
        if (!resolvedPrimary) return [];
        const dirs = [resolvedPrimary];
        if (options.includeCli !== false) {
          if (typeof options.cliDataDir === 'string') {
            if (options.cliDataDir.trim()) dirs.push(resolve(options.cliDataDir.trim()));
          } else if (typeof env?.ANTIGRAVITY_CLI_DATA_DIR === 'string') {
            if (env.ANTIGRAVITY_CLI_DATA_DIR.trim()) dirs.push(resolve(env.ANTIGRAVITY_CLI_DATA_DIR.trim()));
          } else if (basename(resolvedPrimary).toLowerCase() === 'antigravity') {
            dirs.push(join(dirname(resolvedPrimary), 'antigravity-cli'));
          }
        }
        return dirs;
      })();

  const rawExplicit = [];
  if (Array.isArray(options.safetyLogPaths)) {
    for (const p of options.safetyLogPaths) if (typeof p === 'string' && p.trim()) rawExplicit.push(p.trim());
  } else if (typeof options.safetyLogPaths === 'string' && options.safetyLogPaths.trim()) {
    for (const p of options.safetyLogPaths.split(delimiter)) if (p.trim()) rawExplicit.push(p.trim());
  }
  if (typeof env?.ANTIGRAVITY_LANGUAGE_SERVER_LOG === 'string' && env.ANTIGRAVITY_LANGUAGE_SERVER_LOG.trim()) {
    for (const p of env.ANTIGRAVITY_LANGUAGE_SERVER_LOG.split(delimiter)) if (p.trim()) rawExplicit.push(p.trim());
  }

  const isStandardGeminiDir = Boolean(
    resolvedPrimary &&
    basename(resolvedPrimary).toLowerCase() === 'antigravity' &&
    basename(dirname(resolvedPrimary)).toLowerCase() === '.gemini'
  );
  const inferredHome = typeof options.home === 'string'
    ? (options.home.trim() ? resolve(options.home.trim()) : '')
    : (isStandardGeminiDir ? dirname(dirname(resolvedPrimary)) : '');
  const desktopUserDir = typeof options.userDataDir === 'string'
    ? (options.userDataDir.trim() ? resolve(options.userDataDir.trim()) : '')
    : (inferredHome ? defaultDesktopUserDataDir(inferredHome, platform, env) : (env?.ANTIGRAVITY_USER_DATA_DIR || ''));

  const cacheKey = JSON.stringify([dataDirs, rawExplicit, inferredHome, desktopUserDir]);
  const cachedDiscovery = discoveryCache.get(cacheKey);
  let rawCandidates;
  if (!force && cachedDiscovery && now - cachedDiscovery.at < DISCOVERY_CACHE_TTL_MS) {
    rawCandidates = cachedDiscovery.candidates;
  } else {
    rawCandidates = [];
    for (const exp of rawExplicit) {
      const resolvedExp = resolve(exp);
      try {
        const st = statSync(resolvedExp);
        if (st.isDirectory()) collectFlatLogFiles(resolvedExp, rawCandidates, true);
        else if (st.isFile()) rawCandidates.push({ path: resolvedExp, explicit: true });
      } catch {}
    }
    for (const dir of dataDirs) {
      collectFlatLogFiles(dir, rawCandidates, false);
      collectFlatLogFiles(join(dir, 'log'), rawCandidates, false);
      collectFlatLogFiles(join(dir, 'logs'), rawCandidates, false);
    }
    if (inferredHome) {
      for (const serverDir of ['.antigravity-hub-server', '.antigravity-server']) {
        const root = join(inferredHome, serverDir);
        collectFlatLogFiles(join(root, 'data'), rawCandidates, false);
        collectFlatLogFiles(join(root, 'logs'), rawCandidates, false);
        collectFlatLogFiles(join(root, 'data', 'logs'), rawCandidates, false);
      }
    }
    if (desktopUserDir) {
      collectDesktopSessionLogs(join(desktopUserDir, 'logs'), rawCandidates);
    }
    discoveryCache.set(cacheKey, { at: now, candidates: rawCandidates });
  }

  const cutoffMs = now - SAFETY_RETENTION_MS;
  const byIdentity = new Map();
  for (const cand of rawCandidates) {
    let st;
    try {
      st = statSync(cand.path);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (!cand.explicit && st.mtimeMs < cutoffMs) continue;
    let isSymlink = false;
    try {
      isSymlink = lstatSync(cand.path).isSymbolicLink();
    } catch {}
    const id = fileIdentity(cand.path, st);
    const existing = byIdentity.get(id);
    if (!existing || (existing.isSymlink && !isSymlink) || (cand.explicit && !existing.explicit)) {
      byIdentity.set(id, {
        id,
        path: cand.path,
        explicit: cand.explicit,
        isSymlink,
        size: st.size,
        mtimeMs: st.mtimeMs
      });
    }
  }

  return [...byIdentity.values()]
    .sort((a, b) => (b.explicit ? 1 : 0) - (a.explicit ? 1 : 0) || b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))
    .slice(0, SAFETY_MAX_LOG_FILES);
}

function readFileRangeIntoState(fd, startOffset, endOffset, cursor, fileMtimeMs, now) {
  if (endOffset <= startOffset) return 0;
  const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, endOffset - startOffset));
  let pos = startOffset;
  let totalRead = 0;
  let discardFirstPartial = cursor.discardNextPartial === true;
  cursor.discardNextPartial = false;

  while (pos < endOffset) {
    const toRead = Math.min(buf.length, endOffset - pos);
    const bytesRead = readSync(fd, buf, 0, toRead, pos);
    if (bytesRead <= 0) break;
    pos += bytesRead;
    totalRead += bytesRead;
    let slice = buf.subarray(0, bytesRead);
    if (discardFirstPartial) {
      const nl = slice.indexOf(0x0a);
      if (nl === -1) {
        cursor.offset = pos;
        continue;
      }
      slice = slice.subarray(nl + 1);
      discardFirstPartial = false;
    }
    if (slice.length > 0) {
      cursor.carry = parseSafetyLogBuffer(slice, cursor.carry, cursor.state, { fileMtimeMs, now });
    }
    cursor.offset = pos;
  }
  if (discardFirstPartial) cursor.discardNextPartial = true;
  return totalRead;
}

function readFingerprint(fd, offset, fileSize) {
  const len = Math.min(FINGERPRINT_BYTES, Math.max(0, fileSize - offset));
  if (len <= 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(len);
  const n = readSync(fd, out, 0, len, offset);
  return n > 0 ? out.subarray(0, n) : Buffer.alloc(0);
}

function isAtLineBoundary(fd, offset) {
  if (offset <= 0) return true;
  const prev = Buffer.allocUnsafe(1);
  const n = readSync(fd, prev, 0, 1, offset - 1);
  return n === 1 && prev[0] === 0x0a;
}

function updateFileCursor(fileInfo, budgets, now) {
  let fd;
  try {
    fd = openSync(fileInfo.path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const currentId = fileIdentity(fileInfo.path, st);
    let cursor = fileCursorCache.get(fileInfo.path);

    let needsReset = !cursor || cursor.fileId !== currentId || st.size < cursor.offset;
    if (!needsReset && cursor.fingerprint && cursor.fingerprint.length > 0) {
      const check = readFingerprint(fd, cursor.fingerprintOffset, st.size);
      if (check.length < cursor.fingerprint.length || !check.equals(cursor.fingerprint)) {
        needsReset = true;
      }
    }

    if (needsReset) {
      const coldRoom = Math.max(0, budgets.coldRemaining);
      const maxCold = Math.min(SAFETY_MAX_FILE_COLD_BYTES, coldRoom);
      const startOffset = maxCold > 0 ? Math.max(0, st.size - maxCold) : st.size;
      const truncated = startOffset > 0 || (st.size > 0 && maxCold === 0);
      cursor = {
        fileId: currentId,
        path: fileInfo.path,
        offset: startOffset,
        fingerprintOffset: startOffset,
        fingerprint: readFingerprint(fd, startOffset, st.size),
        discardNextPartial: !isAtLineBoundary(fd, startOffset),
        truncated,
        carry: Buffer.alloc(0),
        state: createSafetyParseState()
      };
      const bytesRead = readFileRangeIntoState(fd, startOffset, st.size, cursor, st.mtimeMs, now);
      budgets.coldRemaining = Math.max(0, budgets.coldRemaining - bytesRead);
      fileCursorCache.set(fileInfo.path, cursor);
      return cursor;
    }

    if (st.size > cursor.offset && budgets.appendRemaining > 0) {
      const readUntil = Math.min(st.size, cursor.offset + budgets.appendRemaining);
      if (!cursor.fingerprint || cursor.fingerprint.length === 0) {
        cursor.fingerprintOffset = cursor.offset;
        cursor.fingerprint = readFingerprint(fd, cursor.offset, st.size);
      }
      const bytesRead = readFileRangeIntoState(fd, cursor.offset, readUntil, cursor, st.mtimeMs, now);
      budgets.appendRemaining = Math.max(0, budgets.appendRemaining - bytesRead);
      if (cursor.offset < st.size) cursor.truncated = true;
    }
    return cursor;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function scanSafetyMonitor(appDataDir, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const files = discoverSafetyLogFiles(appDataDir, { ...options, now });
  while (fileCursorCache.size > 64) {
    const oldestKey = fileCursorCache.keys().next().value;
    if (oldestKey === undefined) break;
    fileCursorCache.delete(oldestKey);
  }
  while (discoveryCache.size > 32) {
    const oldestKey = discoveryCache.keys().next().value;
    if (oldestKey === undefined) break;
    discoveryCache.delete(oldestKey);
  }

  if (files.length === 0) {
    return {
      version: 1,
      available: false,
      logsFound: false,
      status: 'missing',
      filesScanned: 0,
      truncated: false,
      bucketMs: SAFETY_BUCKET_MS,
      firstEventMs: null,
      lastEventMs: null,
      lastRateLimitMs: null,
      reasons: [],
      buckets: []
    };
  }

  const budgets = {
    coldRemaining: Number.isFinite(options.maxTotalColdBytes) ? options.maxTotalColdBytes : SAFETY_MAX_TOTAL_COLD_BYTES,
    appendRemaining: Number.isFinite(options.maxAppendBytes) ? options.maxAppendBytes : SAFETY_MAX_APPEND_BYTES
  };

  const mergedBuckets = new Map();
  const globalReasonTotals = new Map();
  let filesScanned = 0;
  let truncated = false;
  let firstEventMs = null;
  let lastEventMs = null;
  let lastRateLimitMs = null;
  const retentionCutoff = now - SAFETY_RETENTION_MS;

  for (const fileInfo of files) {
    const cursor = updateFileCursor(fileInfo, budgets, now);
    if (!cursor) continue;
    filesScanned += 1;
    if (cursor.truncated) truncated = true;
    const st = cursor.state;
    pruneStateRetention(st, retentionCutoff);
    if (st.firstEventMs != null && (firstEventMs == null || st.firstEventMs < firstEventMs)) firstEventMs = st.firstEventMs;
    if (st.lastEventMs != null && (lastEventMs == null || st.lastEventMs > lastEventMs)) lastEventMs = st.lastEventMs;
    if (st.lastRateLimitMs != null && (lastRateLimitMs == null || st.lastRateLimitMs > lastRateLimitMs)) lastRateLimitMs = st.lastRateLimitMs;

    for (const [bKey, b] of st.buckets.entries()) {
      let target = mergedBuckets.get(bKey);
      if (!target) {
        target = {
          t: bKey,
          s1Flagged: 0,
          s1Allowed: 0,
          s2Calls: 0,
          s2InChars: 0,
          s2OutChars: 0,
          s2Escalated: 0,
          s2Failed: 0,
          s2RateLimited: 0,
          s3Calls: 0,
          s3InChars: 0,
          s3OutChars: 0,
          s3Triggered: 0,
          s3Failed: 0,
          s3RateLimited: 0,
          reasons: new Map()
        };
        mergedBuckets.set(bKey, target);
      }
      target.s1Flagged += b.s1Flagged;
      target.s1Allowed += b.s1Allowed;
      target.s2Calls += b.s2Calls;
      target.s2InChars += b.s2InChars;
      target.s2OutChars += b.s2OutChars;
      target.s2Escalated += b.s2Escalated;
      target.s2Failed += b.s2Failed;
      target.s2RateLimited += b.s2RateLimited;
      target.s3Calls += b.s3Calls;
      target.s3InChars += b.s3InChars;
      target.s3OutChars += b.s3OutChars;
      target.s3Triggered += b.s3Triggered;
      target.s3Failed += b.s3Failed;
      target.s3RateLimited += b.s3RateLimited;
      for (const [reason, counts] of b.reasons.entries()) {
        addReasonStat(target, reason, counts[0], counts[1], counts[2], counts[3]);
        const prevScore = globalReasonTotals.get(reason) || 0;
        globalReasonTotals.set(reason, prevScore + counts[3] + (counts[1] + counts[2]) * 1000 + counts[0]);
      }
    }
  }

  const reasonList = [...globalReasonTotals.entries()]
    .filter(([k]) => k !== 'other')
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_TOP_REASONS)
    .map(([k]) => k);
  const reasonIndexMap = new Map(reasonList.map((k, idx) => [k, idx]));
  let otherIndex = -1;

  const buckets = [...mergedBuckets.values()]
    .sort((a, b) => a.t - b.t)
    .map(b => {
      const byIdx = new Map();
      for (const [reason, counts] of b.reasons.entries()) {
        let idx = reasonIndexMap.get(reason);
        if (idx === undefined) {
          if (otherIndex === -1) {
            otherIndex = reasonList.length;
            reasonList.push('other');
          }
          idx = otherIndex;
        }
        let row = byIdx.get(idx);
        if (!row) {
          row = [idx, 0, 0, 0, 0];
          byIdx.set(idx, row);
        }
        row[1] += counts[0];
        row[2] += counts[1];
        row[3] += counts[2];
        row[4] += counts[3];
      }
      const reasonRows = [...byIdx.values()].sort((a, b) => a[0] - b[0]);
      return [
        b.t,
        b.s1Flagged,
        b.s1Allowed,
        b.s2Calls,
        b.s2InChars,
        b.s2OutChars,
        b.s2Escalated,
        b.s2Failed,
        b.s2RateLimited,
        b.s3Calls,
        b.s3InChars,
        b.s3OutChars,
        b.s3Triggered,
        b.s3Failed,
        b.s3RateLimited,
        reasonRows
      ];
    });

  const hasMonitorActivity = buckets.length > 0;
  return {
    version: 1,
    available: hasMonitorActivity,
    logsFound: filesScanned > 0,
    status: filesScanned === 0 ? 'missing' : !hasMonitorActivity ? 'empty' : truncated ? 'partial' : 'ready',
    filesScanned,
    truncated,
    bucketMs: SAFETY_BUCKET_MS,
    firstEventMs,
    lastEventMs,
    lastRateLimitMs,
    reasons: reasonList,
    buckets
  };
}
