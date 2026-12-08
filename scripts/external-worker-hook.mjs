import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const OWNER_CLAIM_TTL_MS = 30_000;
const MAX_OWNER_CLAIMS = 64;
const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const SAFE_BATCH_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,127}$/;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,127}$/;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function syncWaitMs(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function canonicalToolName(raw) {
  if (typeof raw !== 'string') return '';
  const lower = raw.trim().toLowerCase();
  if (!lower) return '';
  if (lower === 'external_worker_run' || /(?:^|[_:/. -])external_worker_run$/.test(lower)) {
    return 'external_worker_run';
  }
  if (lower === 'external_wait_workers' || /(?:^|[_:/. -])external_wait_workers$/.test(lower)) {
    return 'external_wait_workers';
  }
  if (lower === 'external_stop_worker' || /(?:^|[_:/. -])external_stop_worker$/.test(lower)) {
    return 'external_stop_worker';
  }
  return '';
}

function parseArgsObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function extractTargetToolAndArgs(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const topArgs = parseArgsObject(toolCall.args) || parseArgsObject(toolCall.arguments) || {};
  const direct = canonicalToolName(toolCall.name);
  if (direct) {
    return { toolName: direct, args: topArgs };
  }

  const nestedNameCandidates = [
    topArgs.ToolName,
    topArgs.toolName,
    topArgs.tool_name,
    topArgs.name,
    topArgs.mcpToolName,
    topArgs.tool
  ];
  for (const candidate of nestedNameCandidates) {
    const matched = canonicalToolName(candidate);
    if (matched) {
      const nestedArgs = parseArgsObject(topArgs.Arguments)
        || parseArgsObject(topArgs.arguments)
        || parseArgsObject(topArgs.args)
        || parseArgsObject(topArgs.input)
        || topArgs;
      return { toolName: matched, args: nestedArgs };
    }
  }
  return null;
}

function resolveDataDir() {
  const fromEnv = (process.env.PLUGIN_DATA || process.env.AGY_POWERTOOLS_DATA_DIR || '').trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
}

function normalizeCwd(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return '';
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function atomicWriteJson0600(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let renamed = false;
  try {
    writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx', encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try { chmodSync(temp, 0o600); } catch {}
    }
    const retryUntil = Date.now() + 800;
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temp, filePath);
        renamed = true;
        break;
      } catch (err) {
        const remaining = retryUntil - Date.now();
        if (process.platform !== 'win32' || !RETRYABLE_RENAME_CODES.has(err?.code) || remaining <= 0) throw err;
        syncWaitMs(Math.min(remaining, 10 * (attempt + 1)));
      }
    }
    if (process.platform !== 'win32') {
      try { chmodSync(filePath, 0o600); } catch {}
    }
  } finally {
    if (!renamed) {
      try { unlinkSync(temp); } catch {}
    }
  }
}

function withFileLock(lockPath, fn) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 800;
  let acquired = false;
  let attempt = 0;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') break;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 5000) {
          try { unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {
        continue;
      }
      attempt += 1;
      syncWaitMs(Math.min(20, 5 + attempt * 3));
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try { unlinkSync(lockPath); } catch {}
    }
  }
}

function recordClaimFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  const matched = extractTargetToolAndArgs(payload.toolCall);
  if (!matched) return;

  const rawConv = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  if (!rawConv || rawConv.startsWith('-') || !SAFE_CONVERSATION_ID_RE.test(rawConv)) return;

  const args = matched.args || {};
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  const promptHash = prompt ? createHash('sha256').update(prompt, 'utf8').digest('hex') : '';
  const cwd = normalizeCwd(typeof args.cwd === 'string' ? args.cwd : '');
  const role = typeof args.role === 'string' ? args.role.trim().slice(0, 80) : '';
  const rawSid = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
  const sessionId = rawSid && !rawSid.startsWith('-') && SAFE_SESSION_ID_RE.test(rawSid) ? rawSid : '';
  const rawBid = typeof args.batchId === 'string' ? args.batchId.trim() : '';
  const batchId = rawBid && !rawBid.startsWith('-') && SAFE_BATCH_ID_RE.test(rawBid) ? rawBid : '';
  const toolCallId = typeof payload.toolCall?.id === 'string' ? payload.toolCall.id.trim().slice(0, 128) : '';

  let memberKey = '';
  if (Array.isArray(args.members) && args.members.length) {
    const sids = [...new Set(
      args.members
        .map(m => (typeof m?.sessionId === 'string' ? m.sessionId.trim() : ''))
        .filter(s => s && !s.startsWith('-') && SAFE_SESSION_ID_RE.test(s))
    )].sort();
    if (sids.length) memberKey = sids.slice(0, 32).join(',');
  }

  const nowMs = Date.now();
  const claim = {
    id: randomBytes(8).toString('hex'),
    conversationId: rawConv,
    toolCallId,
    toolName: matched.toolName,
    promptHash,
    cwd,
    role,
    sessionId,
    ...(memberKey ? { memberKey } : {}),
    batchId,
    ts: nowMs,
    expiresAt: nowMs + OWNER_CLAIM_TTL_MS
  };

  const filePath = join(resolveDataDir(), 'external-wakeup', 'owner-claims.json');
  withFileLock(`${filePath}.lock`, () => {
    let existing = [];
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed?.claims)) {
          existing = parsed.claims.filter(c => {
            if (!c || typeof c !== 'object') return false;
            const ts = Number(c.ts);
            if (!Number.isFinite(ts) || nowMs - ts > OWNER_CLAIM_TTL_MS) return false;
            if (toolCallId && c.toolCallId === toolCallId) return false;
            return true;
          });
        }
      } catch {}
    }
    existing.push(claim);
    atomicWriteJson0600(filePath, { version: 1, claims: existing.slice(-MAX_OWNER_CLAIMS) });
  });
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    if (raw.trim()) {
      recordClaimFromPayload(JSON.parse(raw));
    }
  } catch {}
  process.stdout.write('{"decision":"allow"}\n');
});
