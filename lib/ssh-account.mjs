import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { createServer } from 'node:net';
import { atomicWriteJson } from './atomic-fs.mjs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const CRED_EMAIL_RE = /^[^\s@"\\]+@[^\s@"\\]+\.[^\s@"\\]+$/;
const REFRESH_HASH_RE = /^[a-f0-9]{12}$/;
const GO_KEYRING_B64_PREFIX = 'go-keyring-base64:';
const BASE64_BODY_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_TOKEN_FILE_BYTES = 64 * 1024;
const MAX_UNWRAP_DEPTH = 2;
const MAX_TIMELINE_ENTRIES = 256;
const MAX_LEDGER_HOSTS = 64;
const MAX_PINNED_REQUESTS_PER_HOST = 20000;
const FUTURE_SKEW_MS = 60 * 1000;
const LIVE_PIN_GRACE_MS = 5 * 60 * 1000;
const LEDGER_VERSION = 1;
const switchingCredentialPaths = new Set();

async function acquireCredentialSwitchLocks(paths) {
  if (paths.some(path => switchingCredentialPaths.has(path))) return null;
  for (const path of paths) switchingCredentialPaths.add(path);
  const servers = [];
  const release = async () => {
    try {
      await Promise.all(servers.map(server => new Promise(done => server.close(done))));
    } finally {
      for (const path of paths) switchingCredentialPaths.delete(path);
    }
  };
  // An abstract Unix socket releases the cross-process lock even if a worker exits abruptly.
  if (process.platform === 'linux') {
    try {
      for (const path of [...paths].sort()) {
        const key = createHash('sha256').update(path).digest('hex');
        const server = createServer(socket => socket.destroy());
        await new Promise((accept, reject) => {
          server.once('error', reject);
          server.listen(`\0agy-powertools-credential-${process.getuid()}-${key}`, accept);
        });
        servers.push(server);
      }
    } catch (error) {
      await release();
      if (error?.code === 'EADDRINUSE') return null;
      throw error;
    }
  }
  return release;
}

function normalizeEmail(value) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return clean.length <= 254 && CRED_EMAIL_RE.test(clean) ? clean : '';
}

function normalizeRefreshHash(value) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return REFRESH_HASH_RE.test(clean) ? clean : '';
}

function hashSecretShort(secret) {
  const clean = typeof secret === 'string' ? secret.trim() : '';
  if (!clean) return '';
  const buf = Buffer.from(clean, 'utf8');
  try {
    return createHash('sha256').update(buf).digest('hex').slice(0, 12).toLowerCase();
  } finally {
    buf.fill(0);
  }
}

function decodeStrictBase64(encoded) {
  const compact = String(encoded || '').replace(/\s+/g, '');
  if (!compact || !BASE64_BODY_RE.test(compact)) return null;
  const decoded = Buffer.from(compact, 'base64');
  return decoded.length ? decoded : null;
}

function extractOAuthMeta(bufferOrText, depth = 0) {
  if (!bufferOrText || depth > MAX_UNWRAP_DEPTH) return { email: '', refreshHash: '' };
  try {
    const text = Buffer.isBuffer(bufferOrText) ? bufferOrText.toString('utf8') : String(bufferOrText);
    const trimmed = text.trim();
    if (trimmed.startsWith(GO_KEYRING_B64_PREFIX)) {
      if (depth >= MAX_UNWRAP_DEPTH) return { email: '', refreshHash: '' };
      const decoded = decodeStrictBase64(trimmed.slice(GO_KEYRING_B64_PREFIX.length));
      if (!decoded) return { email: '', refreshHash: '' };
      try {
        return extractOAuthMeta(decoded, depth + 1);
      } finally {
        decoded.fill(0);
      }
    }
    if (!trimmed.startsWith('{')) return { email: '', refreshHash: '' };
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      let email = normalizeEmail(parsed.id_token_email || parsed.email);
      let refreshHash = hashSecretShort(
        (parsed.token && typeof parsed.token === 'object' ? parsed.token.refresh_token : '') ||
        (typeof parsed.refresh_token === 'string' ? parsed.refresh_token : '')
      );
      if ((!email || !refreshHash) && typeof parsed.token === 'string' && parsed.token && depth < MAX_UNWRAP_DEPTH) {
        const inner = decodeStrictBase64(parsed.token);
        if (inner) {
          try {
            const nested = extractOAuthMeta(inner, depth + 1);
            if (!email) email = nested.email;
            if (!refreshHash) refreshHash = nested.refreshHash;
          } finally {
            inner.fill(0);
          }
        }
      }
      return { email, refreshHash };
    }
  } catch { /* Ignore unreadable or non-JSON token file. */ }
  return { email: '', refreshHash: '' };
}

function decodeStandaloneOAuthEnvelope(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch {}
  if (parsed?.v !== 1 || typeof parsed.token !== 'string') {
    throw new Error('远端凭据备份格式无效，请重新添加该账号');
  }
  const token = decodeStrictBase64(parsed.token);
  let scope = null;
  try {
    if (!token || token.length > MAX_TOKEN_FILE_BYTES) {
      throw new Error('远端凭据备份内容无效，请重新添加该账号');
    }
    if (parsed.scope != null) {
      scope = parsed.scope === '' ? Buffer.alloc(0) : (typeof parsed.scope === 'string' ? decodeStrictBase64(parsed.scope) : null);
      if (!scope || scope.length > MAX_TOKEN_FILE_BYTES) {
        throw new Error('远端凭据 scope 内容无效，请重新添加该账号');
      }
    }
    return { token, scope, clearScope: parsed.scope === null };
  } catch (error) {
    token?.fill(0);
    scope?.fill(0);
    throw error;
  }
}

export function extractStandaloneOAuthEnvelopeMeta(bufferOrText) {
  const { token, scope } = decodeStandaloneOAuthEnvelope(bufferOrText.toString());
  try {
    return extractOAuthMeta(token);
  } finally {
    token.fill(0);
    scope?.fill(0);
  }
}

function atomicWriteJsonSafe(targetPath, payload) {
  try {
    atomicWriteJson(targetPath, payload, { mode: 0o600, dirMode: 0o700, pretty: false });
    return true;
  } catch {
    return false;
  }
}

export function sanitizeAccountTimeline(entries) {
  if (!Array.isArray(entries)) return [];
  const valid = [];
  for (const item of entries) {
    const email = normalizeEmail(item?.email);
    const sinceMs = Number(item?.sinceMs);
    if (!email || !Number.isFinite(sinceMs) || sinceMs < 0) continue;
    const refreshHash = normalizeRefreshHash(item?.refreshHash);
    valid.push({ email, sinceMs: Math.floor(sinceMs), ...(refreshHash ? { refreshHash } : {}) });
  }
  valid.sort((a, b) => a.sinceMs - b.sinceMs);
  const collapsed = [];
  for (const entry of valid) {
    const prev = collapsed[collapsed.length - 1];
    if (prev && prev.email === entry.email) {
      if (entry.refreshHash && !prev.refreshHash) prev.refreshHash = entry.refreshHash;
      continue;
    }
    collapsed.push(entry);
  }
  return collapsed.slice(-MAX_TIMELINE_ENTRIES);
}

export function mergeAccountTimelines(...timelines) {
  const combined = [];
  for (const list of timelines) {
    if (Array.isArray(list)) combined.push(...list);
  }
  return sanitizeAccountTimeline(combined);
}

export function resolveAccountFromTimeline(timeline, timestampMs) {
  if (!Number.isFinite(timestampMs) || !Array.isArray(timeline) || !timeline.length) return '';
  for (let i = timeline.length - 1; i >= 0; i--) {
    const entry = timeline[i];
    if (entry && Number.isFinite(entry.sinceMs) && timestampMs >= entry.sinceMs) {
      return normalizeEmail(entry.email);
    }
  }
  return '';
}

export function sanitizeRemoteAccount(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const email = normalizeEmail(raw.email);
  if (!email) return null;
  const tokenMtimeMs = Number.isFinite(raw.tokenMtimeMs) && raw.tokenMtimeMs > 0
    ? Math.floor(raw.tokenMtimeMs)
    : null;
  const refreshHash = normalizeRefreshHash(raw.refreshHash);
  const source = typeof raw.source === 'string' && raw.source.trim()
    ? raw.source.trim().slice(0, 64)
    : 'remote';
  return {
    email,
    ...(tokenMtimeMs !== null ? { tokenMtimeMs } : {}),
    ...(refreshHash ? { refreshHash } : {}),
    source
  };
}

function stageSecureBuffer(targetPath, buffer) {
  const dir = dirname(targetPath);
  const temp = join(dir, `.${randomUUID()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(temp, buffer, { flag: 'wx', mode: 0o600 });
    return temp;
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

function shortEnvelopeHash(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 12).toUpperCase();
}

export function resolveStandaloneTokenPath({ home = homedir(), env = process.env, tokenPath = '' } = {}) {
  if (typeof tokenPath === 'string' && tokenPath.trim()) return tokenPath.trim();
  if (typeof env?.ANTIGRAVITY_STANDALONE_TOKEN_PATH === 'string' && env.ANTIGRAVITY_STANDALONE_TOKEN_PATH.trim()) {
    return env.ANTIGRAVITY_STANDALONE_TOKEN_PATH.trim();
  }
  return join(home, '.gemini', 'jetski-standalone-oauth-token');
}

export function resolveStandaloneScopePath({ home = homedir(), env = process.env, scopePath = '' } = {}) {
  if (typeof scopePath === 'string' && scopePath.trim()) return scopePath.trim();
  if (typeof env?.ANTIGRAVITY_STANDALONE_SCOPE_PATH === 'string' && env.ANTIGRAVITY_STANDALONE_SCOPE_PATH.trim()) {
    return env.ANTIGRAVITY_STANDALONE_SCOPE_PATH.trim();
  }
  const configHome = typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : join(home, '.config');
  return join(configHome, 'antigravity', 'credential-user-scope');
}

function readSafeRegularBuffer(filePath, { allowEmpty = false } = {}) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, ok: false, buf: null, mtimeMs: null, error: '' };
    return { exists: false, ok: false, buf: null, mtimeMs: null, error: error?.message || '读取凭据文件失败' };
  }
  if (!st || !st.isFile() || st.isSymbolicLink() || (!allowEmpty && st.size === 0) || st.size > MAX_TOKEN_FILE_BYTES) {
    return { exists: true, ok: false, buf: null, mtimeMs: null, error: '凭据文件无效或为符号链接' };
  }
  try {
    const buf = readFileSync(filePath);
    const mtimeMs = Number.isFinite(st.mtimeMs) && st.mtimeMs > 0 ? Math.floor(st.mtimeMs) : null;
    return { exists: true, ok: true, buf, mtimeMs, error: '' };
  } catch (error) {
    return { exists: true, ok: false, buf: null, mtimeMs: null, error: error?.message || '读取凭据文件失败' };
  }
}

function assertWritableRegularTarget(filePath) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('目标凭据路径不是普通文件，已拒绝写入');
    }
    return st;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function canonicalCredentialPath(path) {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if (error?.code !== 'ENOENT' || dirname(absolute) === absolute) throw error;
    return join(canonicalCredentialPath(dirname(absolute)), basename(absolute));
  }
}

function readProcessCredentialPaths(procPath) {
  const raw = readFileSync(join(procPath, 'environ'));
  try {
    const env = Object.fromEntries(raw.toString('utf8').split('\0').flatMap(item => {
      const equal = item.indexOf('=');
      const key = item.slice(0, equal);
      return ['HOME', 'XDG_CONFIG_HOME', 'ANTIGRAVITY_STANDALONE_TOKEN_PATH', 'ANTIGRAVITY_STANDALONE_SCOPE_PATH'].includes(key)
        ? [[key, item.slice(equal + 1)]] : [];
    }));
    const paths = [
      resolveStandaloneTokenPath({ home: env.HOME || '', env }),
      resolveStandaloneScopePath({ home: env.HOME || '', env })
    ];
    if (paths.some(path => !isAbsolute(path))) throw new Error('无法确认远端进程使用的凭据路径');
    return paths.map(canonicalCredentialPath);
  } finally {
    raw.fill(0);
  }
}

const REMOTE_LS_BASE_RE = /^language_server(?:[_.-][a-z0-9_.-]+)?$/i;
const REMOTE_LS_INSTALL_RE = /\/(?:\.antigravity-hub-server\/bin\/(?:[^/]+\/)?|\.antigravity-server\/bin\/(?:[^/]+\/)?|antigravity\/(?:bin\/)?)language_server[^/]*$/i;

function scanRemoteLanguageServers({
  procDir = '/proc',
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  selfPid = process.pid,
  parentPid = process.ppid,
  platform = process.platform,
  customProcDir = false,
  credentialPaths = null
} = {}) {
  const pids = [];
  const unknownPids = [];
  if (platform !== 'linux' && !customProcDir && procDir === '/proc') return { pids, unknownPids, supported: false };
  let entries;
  try {
    entries = readdirSync(procDir);
  } catch {
    return { pids, unknownPids, supported: false };
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 1 || pid === selfPid || pid === parentPid) continue;
    try {
      if (uid !== null) {
        const statusText = readFileSync(join(procDir, name, 'status'), 'utf8');
        if (/^State:\s*[ZX]\b/m.test(statusText)) continue;
        const uidMatch = statusText.match(/^Uid:\s*(\d+)/m);
        if (!uidMatch || Number(uidMatch[1]) !== uid) continue;
      }
      const rawCmd = readFileSync(join(procDir, name, 'cmdline'));
      if (!rawCmd.length) continue;
      const args = rawCmd.toString('utf8').split('\0').filter(Boolean);
      if (!args.length) continue;
      // The kernel's executable path identifies the installed server. Generic LS flags
      // are also used by other editors running under the same user.
      if (!REMOTE_LS_BASE_RE.test(basename(args[0]))) continue;
      const workspaceArg = args.indexOf('--workspace_id');
      const sshWorkspace = workspaceArg >= 0 && args[workspaceArg + 1] === 'agy-hub-ssh' && args.includes('--persistent_mode');
      let executable = args[0];
      if (procDir === '/proc') {
        try {
          executable = readlinkSync(join(procDir, name, 'exe')).replace(/ \(deleted\)$/, '');
        } catch {
          if ((REMOTE_LS_INSTALL_RE.test(args[0]) || sshWorkspace) && lstatProcessStillExists(procDir, name)) unknownPids.push(pid);
          continue;
        }
      }
      if (!REMOTE_LS_BASE_RE.test(basename(executable)) || !(REMOTE_LS_INSTALL_RE.test(executable) || sshWorkspace)) continue;
      if (credentialPaths) {
        try {
          const paths = readProcessCredentialPaths(join(procDir, name));
          if (!paths.some(path => credentialPaths.includes(path))) continue;
        } catch {
          if (lstatProcessStillExists(procDir, name)) unknownPids.push(pid);
          continue;
        }
      }
      pids.push(pid);
    } catch { /* Process exited or unreadable. */ }
  }
  pids.sort((a, b) => a - b);
  return { pids, unknownPids, supported: true };
}

function lstatProcessStillExists(procDir, name) {
  try {
    lstatSync(join(procDir, name));
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

export function findRemoteLanguageServerPids(options) {
  return scanRemoteLanguageServers(options).pids;
}

export async function stopRemoteLanguageServers({
  procDir = '/proc',
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  selfPid = process.pid,
  parentPid = process.ppid,
  platform = process.platform,
  customProcDir = false,
  credentialPaths = null,
  automatic = false,
  killFn = (pid, sig) => process.kill(pid, sig),
  sleepFn = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms)),
  termTimeoutMs = 3000,
  killTimeoutMs = 1500
} = {}) {
  const scan = () => scanRemoteLanguageServers({ procDir, uid, selfPid, parentPid, platform, customProcDir, credentialPaths });
  const { pids: targets, unknownPids, supported } = scan();
  if (!supported || unknownPids.length || (automatic && targets.length !== 1)) {
    return {
      ok: false,
      ...(automatic ? { autoSwitchDeferred: true } : {}),
      error: '无法确认共享远端凭据的会话已安全停止，请稍候重试',
      remainingPids: [...targets, ...unknownPids]
    };
  }
  if (!targets.length) return { ok: true, stoppedPids: [], remainingPids: [] };

  const isAlive = pid => {
    try {
      killFn(pid, 0);
      try {
        const status = readFileSync(join(procDir, String(pid), 'status'), 'utf8');
        if (/^State:\s*[ZX]\b/m.test(status)) return false;
      } catch { /* The signal check still applies if procfs is unavailable. */ }
      return true;
    } catch (error) {
      return error?.code !== 'ESRCH';
    }
  };
  const signal = (pid, sig) => {
    if (!credentialPaths || scan().pids.includes(pid)) killFn(pid, sig);
  };

  let remaining = [];
  for (const pid of targets) {
    try {
      signal(pid, 'SIGTERM');
      remaining.push(pid);
    } catch (error) {
      if (error?.code !== 'ESRCH') {
        return { ok: false, stoppedPids: [], remainingPids: targets, error: error?.message || '无法向远端 language_server 发送退出信号' };
      }
    }
  }

  const waitUntilExited = async (pids, budgetMs) => {
    let alive = pids.filter(isAlive);
    const deadline = Date.now() + Math.max(0, budgetMs);
    while (alive.length && Date.now() < deadline) {
      await sleepFn(Math.min(100, Math.max(10, deadline - Date.now())));
      alive = alive.filter(isAlive);
    }
    return alive;
  };

  remaining = await waitUntilExited(remaining, termTimeoutMs);
  if (remaining.length) {
    for (const pid of remaining) {
      try {
        signal(pid, 'SIGKILL');
      } catch (error) {
        if (error?.code !== 'ESRCH') {
          return {
            ok: false,
            stoppedPids: targets.filter(p => !remaining.includes(p)),
            remainingPids: remaining,
            error: error?.message || '无法强制结束远端 language_server 进程'
          };
        }
      }
    }
    remaining = await waitUntilExited(remaining, killTimeoutMs);
  }

  const stoppedPids = targets.filter(pid => !remaining.includes(pid));
  if (credentialPaths && !remaining.length) {
    const after = scan();
    remaining = [...after.pids, ...after.unknownPids];
    if (!after.supported || remaining.length) {
      return { ok: false, stoppedPids, remainingPids: remaining };
    }
  }
  return {
    ok: remaining.length === 0,
    stoppedPids,
    remainingPids: remaining
  };
}

export function inspectStandaloneOAuthState({
  home = homedir(),
  env = process.env,
  tokenPath = '',
  scopePath = '',
  procDir = '/proc',
  platform = process.platform,
  customProcDir = false
} = {}) {
  const resolvedToken = resolveStandaloneTokenPath({ home, env, tokenPath });
  const resolvedScope = resolveStandaloneScopePath({ home, env, scopePath });
  let credentialScopes = [];
  let lsPids = [];
  let canManage = false;
  try {
    const credentialPaths = [resolvedToken, resolvedScope].map(canonicalCredentialPath);
    const writers = scanRemoteLanguageServers({ procDir, platform, customProcDir, credentialPaths });
    lsPids = writers.pids;
    canManage = writers.supported && !writers.unknownPids.length && credentialPaths[0] !== credentialPaths[1];
    credentialScopes = credentialPaths.map(path => createHash('sha256').update(JSON.stringify([hostname(), process.getuid?.(), path])).digest('hex'));
  } catch { /* No confirmed credential scope. */ }
  const tokenRes = readSafeRegularBuffer(resolvedToken);
  if (!tokenRes.ok || !tokenRes.buf) {
    return {
      exists: false,
      fileSupported: false,
      platform,
      email: '',
      refreshHash: '',
      hash: '',
      tokenMtimeMs: null,
      scopeExists: false,
      lsPids
    };
  }
  let scopeRes = null;
  let envelopeBuf = null;
  try {
    scopeRes = readSafeRegularBuffer(resolvedScope, { allowEmpty: true });
    const { email, refreshHash } = extractOAuthMeta(tokenRes.buf);
    envelopeBuf = Buffer.from(JSON.stringify({
      v: 1,
      token: tokenRes.buf.toString('base64'),
      scope: scopeRes.ok && scopeRes.buf ? scopeRes.buf.toString('base64') : null
    }), 'utf8');
    const hash = shortEnvelopeHash(envelopeBuf);
    return {
      exists: true,
      fileSupported: Boolean(email),
      safeToSwitch: canManage && (scopeRes.ok || !scopeRes.error),
      credentialScopes,
      platform,
      email,
      refreshHash,
      hash,
      tokenMtimeMs: tokenRes.mtimeMs,
      scopeExists: Boolean(scopeRes.ok && scopeRes.buf),
      lsPids
    };
  } finally {
    tokenRes.buf?.fill(0);
    scopeRes?.buf?.fill(0);
    envelopeBuf?.fill(0);
  }
}

export function readStandaloneOAuthEnvelope({
  home = homedir(),
  env = process.env,
  tokenPath = '',
  scopePath = '',
  expectedEmail = '',
  expectedHash = ''
} = {}) {
  const resolvedToken = resolveStandaloneTokenPath({ home, env, tokenPath });
  const resolvedScope = resolveStandaloneScopePath({ home, env, scopePath });
  const normalizedExpected = normalizeEmail(expectedEmail);
  if (expectedEmail && !normalizedExpected) return { ok: false, exists: false, error: '目标账号邮箱无效' };
  const normalizedExpectedHash = String(expectedHash || '').trim().toUpperCase();
  const tokenRes = readSafeRegularBuffer(resolvedToken);
  if (!tokenRes.ok || !tokenRes.buf) {
    return {
      ok: false,
      exists: false,
      error: tokenRes.error || '未检测到远端登录凭据文件（~/.gemini/jetski-standalone-oauth-token）'
    };
  }
  let scopeRes = null;
  let envelopeBuf = null;
  try {
    scopeRes = readSafeRegularBuffer(resolvedScope, { allowEmpty: true });
    if (!scopeRes.ok && scopeRes.error) return { ok: false, exists: true, error: scopeRes.error };
    const { email, refreshHash } = extractOAuthMeta(tokenRes.buf);
    if (normalizedExpected && email !== normalizedExpected) {
      return {
        ok: false,
        exists: true,
        mismatch: true,
        actualEmail: email,
        expectedEmail: normalizedExpected,
        error: email
          ? `远端凭据属于 ${email}，与目标账号 ${normalizedExpected} 不一致，已跳过读取以防凭据串号`
          : `无法确认远端凭据属于目标账号 ${normalizedExpected}，已跳过读取以防凭据串号`
      };
    }
    envelopeBuf = Buffer.from(JSON.stringify({
      v: 1,
      token: tokenRes.buf.toString('base64'),
      scope: scopeRes.ok && scopeRes.buf ? scopeRes.buf.toString('base64') : null
    }), 'utf8');
    const hash = shortEnvelopeHash(envelopeBuf);
    if (normalizedExpectedHash && hash !== normalizedExpectedHash) {
      return { ok: false, exists: true, error: 'credential changed since inspection' };
    }
    return {
      ok: true,
      exists: true,
      envelope: envelopeBuf.toString('utf8'),
      bytes: envelopeBuf.length,
      hash,
      email,
      refreshHash,
      tokenMtimeMs: tokenRes.mtimeMs
    };
  } finally {
    tokenRes.buf?.fill(0);
    scopeRes?.buf?.fill(0);
    envelopeBuf?.fill(0);
  }
}

export async function applyStandaloneOAuthEnvelope(
  envelopeText,
  {
    home = homedir(),
    env = process.env,
    tokenPath = '',
    scopePath = '',
    expectedEmail = '',
    expectedHash = '',
    expectedCurrentHash = '',
    stopLanguageServers = true,
    automatic = false,
    stopFn = stopRemoteLanguageServers,
    procDir = '/proc',
    platform = process.platform,
    customProcDir = false
  } = {}
) {
  if (typeof envelopeText !== 'string' || !envelopeText.trim()) {
    return { ok: false, error: '远端凭据备份内容为空' };
  }
  const normalizedExpected = normalizeEmail(expectedEmail);
  if (expectedEmail && !normalizedExpected) return { ok: false, error: '目标账号邮箱无效' };
  const normalizedExpectedHash = String(expectedHash || '').trim().toUpperCase();
  const resolvedToken = resolveStandaloneTokenPath({ home, env, tokenPath });
  const resolvedScope = resolveStandaloneScopePath({ home, env, scopePath });

  let envelopeBuf = null;
  let tokenBuf = null;
  let scopeBuf = null;
  let stagedToken;
  let stagedScope;
  let previousScope;
  let releaseLocks;
  let stoppedPids = [];
  try {
    envelopeBuf = Buffer.from(envelopeText, 'utf8');
    const hash = shortEnvelopeHash(envelopeBuf);
    if (normalizedExpectedHash && hash !== normalizedExpectedHash) {
      return { ok: false, error: 'credential changed since inspection' };
    }
    const { token, scope, clearScope } = decodeStandaloneOAuthEnvelope(envelopeText);
    tokenBuf = token;
    scopeBuf = scope;
    const { email, refreshHash } = extractOAuthMeta(tokenBuf);
    if (normalizedExpected && email !== normalizedExpected) {
      return {
        ok: false,
        mismatch: true,
        actualEmail: email,
        expectedEmail: normalizedExpected,
        error: email
          ? `备份凭据属于 ${email}，与目标账号 ${normalizedExpected} 不一致，已跳过写入以防凭据串号`
          : `无法确认备份凭据属于目标账号 ${normalizedExpected}，已跳过写入以防凭据串号`
      };
    }

    assertWritableRegularTarget(resolvedToken);
    assertWritableRegularTarget(resolvedScope);
    const credentialPaths = [resolvedToken, resolvedScope].map(canonicalCredentialPath);
    if (credentialPaths[0] === credentialPaths[1]) {
      return { ok: false, error: '远端 token 和 scope 指向同一文件' };
    }
    releaseLocks = await acquireCredentialSwitchLocks(credentialPaths);
    if (!releaseLocks) {
      return { ok: false, ...(automatic ? { autoSwitchDeferred: true } : {}), error: '远端凭据正在切换，请稍候重试' };
    }
    const checkCurrentCredential = () => {
      if (!expectedCurrentHash) return;
      const current = readStandaloneOAuthEnvelope({ tokenPath: resolvedToken, scopePath: resolvedScope, expectedHash: expectedCurrentHash });
      if (!current.ok) throw new Error('远端凭据在备份后已变化，请重新同步后切换');
    };
    checkCurrentCredential();
    stagedToken = stageSecureBuffer(resolvedToken, tokenBuf);
    if (scopeBuf) stagedScope = stageSecureBuffer(resolvedScope, scopeBuf);

    if (stopLanguageServers) {
      const stopRes = await stopFn({ procDir, platform, customProcDir, credentialPaths, automatic });
      stoppedPids = Array.isArray(stopRes?.stoppedPids) ? stopRes.stoppedPids : [];
      if (!stopRes?.ok) {
        return {
          ok: false,
          ...(stopRes?.autoSwitchDeferred ? { autoSwitchDeferred: true } : {}),
          stoppedPids,
          error: stopRes?.error || '无法停止远端 language_server 进程，已中止写入以防止旧进程回写覆盖凭据',
          remainingPids: stopRes?.remainingPids || []
        };
      }
    }

    assertWritableRegularTarget(resolvedToken);
    checkCurrentCredential();
    const scopeInfo = assertWritableRegularTarget(resolvedScope);
    if (scopeInfo && (scopeBuf || clearScope)) {
      if (scopeInfo.size > MAX_TOKEN_FILE_BYTES) throw new Error('原有 scope 文件过大，无法安全回滚');
      const originalScope = readFileSync(resolvedScope);
      try {
        previousScope = stageSecureBuffer(resolvedScope, originalScope);
      } finally {
        originalScope.fill(0);
      }
    }

    if (stagedScope) renameSync(stagedScope, resolvedScope);
    else if (clearScope && scopeInfo) unlinkSync(resolvedScope);
    // The token rename commits the switch. Keep the previous scope until it succeeds.
    try {
      renameSync(stagedToken, resolvedToken);
    } catch (error) {
      try {
        if (previousScope) renameSync(previousScope, resolvedScope);
        else if (stagedScope) unlinkSync(resolvedScope);
      } catch {
        const backupPath = previousScope;
        previousScope = undefined;
        throw new Error(backupPath
          ? `远端凭据未切换，恢复原有 scope 失败。备份保留于 ${backupPath}`
          : '远端凭据未切换，清理新 scope 文件失败');
      }
      throw error;
    }

    return {
      ok: true,
      hash,
      email,
      refreshHash,
      stoppedPids
    };
  } catch (error) {
    return { ok: false, stoppedPids, error: error?.message || '写入远端凭据文件失败' };
  } finally {
    for (const path of [stagedToken, stagedScope, previousScope]) {
      if (path) {
        try { rmSync(path, { force: true }); } catch {}
      }
    }
    envelopeBuf?.fill(0);
    tokenBuf?.fill(0);
    scopeBuf?.fill(0);
    await releaseLocks?.();
  }
}

export function readStandaloneOAuthAccount({ home = homedir(), env = process.env, tokenPath = '' } = {}) {
  const filePath = typeof tokenPath === 'string' && tokenPath.trim()
    ? tokenPath.trim()
    : (typeof env?.ANTIGRAVITY_STANDALONE_TOKEN_PATH === 'string' && env.ANTIGRAVITY_STANDALONE_TOKEN_PATH.trim()
      ? env.ANTIGRAVITY_STANDALONE_TOKEN_PATH.trim()
      : join(home, '.gemini', 'jetski-standalone-oauth-token'));
  if (!filePath) return null;
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    return null;
  }
  if (!st || !st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_TOKEN_FILE_BYTES) {
    return null;
  }
  let buf = null;
  try {
    buf = readFileSync(filePath);
    const { email, refreshHash } = extractOAuthMeta(buf);
    if (!email) return null;
    const tokenMtimeMs = Number.isFinite(st.mtimeMs) && st.mtimeMs > 0 ? Math.floor(st.mtimeMs) : null;
    return {
      email,
      ...(tokenMtimeMs !== null ? { tokenMtimeMs } : {}),
      ...(refreshHash ? { refreshHash } : {}),
      source: 'standalone-oauth-file'
    };
  } catch {
    return null;
  } finally {
    if (buf) buf.fill(0);
  }
}

function readTimelineJsonFile(filePath) {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 512 * 1024) return [];
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return sanitizeAccountTimeline(Array.isArray(parsed) ? parsed : parsed?.timeline);
  } catch {
    return [];
  }
}

export function readRemoteAccountTimeline(appDataDir) {
  if (typeof appDataDir !== 'string' || !appDataDir.trim()) return [];
  const pluginDir = join(appDataDir, 'plugin_data', 'agy-powertools');
  const nativeTimeline = readTimelineJsonFile(join(pluginDir, 'account-timeline.json'));
  const sshTimeline = readTimelineJsonFile(join(pluginDir, 'ssh-account-timeline.json'));
  return mergeAccountTimelines(nativeTimeline, sshTimeline);
}

function appendAccountToTimeline(timeline, { email, sinceMs, refreshHash = '' }, now = Date.now()) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) return { timeline, changed: false };
  const cleanHash = normalizeRefreshHash(refreshHash);
  const clampedNow = Number.isFinite(now) ? Math.floor(now) : Date.now();
  const anchorMs = Number.isFinite(sinceMs) && sinceMs > 0 && sinceMs <= clampedNow + FUTURE_SKEW_MS
    ? Math.floor(sinceMs)
    : clampedNow;

  const next = sanitizeAccountTimeline(timeline);
  if (!next.length) {
    next.push({ email: cleanEmail, sinceMs: anchorMs, ...(cleanHash ? { refreshHash: cleanHash } : {}) });
    return { timeline: next, changed: true };
  }
  const last = next[next.length - 1];
  if (last.email === cleanEmail) {
    let changed = false;
    // Keep the earliest valid anchor so token refreshes do not shrink historical coverage.
    if (anchorMs < last.sinceMs) {
      const prev = next.length >= 2 ? next[next.length - 2] : null;
      const floored = prev ? Math.max(anchorMs, prev.sinceMs + 1) : anchorMs;
      if (floored < last.sinceMs) {
        last.sinceMs = floored;
        changed = true;
      }
    }
    if (cleanHash && last.refreshHash !== cleanHash) {
      last.refreshHash = cleanHash;
      changed = true;
    }
    return { timeline: next, changed };
  }
  // Do not let an older token file overwrite a newer live account observation (e.g. chimera credential).
  if (Number.isFinite(sinceMs) && sinceMs > 0 && sinceMs < last.sinceMs) {
    return { timeline: next, changed: false };
  }
  const nextSince = Math.max(anchorMs, last.sinceMs + 1);
  next.push({ email: cleanEmail, sinceMs: nextSince, ...(cleanHash ? { refreshHash: cleanHash } : {}) });
  return { timeline: next.slice(-MAX_TIMELINE_ENTRIES), changed: true };
}

export function recordRemoteAccountObservation(appDataDir, rawAccount, { now = Date.now() } = {}) {
  const account = sanitizeRemoteAccount(rawAccount);
  if (typeof appDataDir !== 'string' || !appDataDir.trim()) {
    return {
      account,
      timeline: account
        ? appendAccountToTimeline([], { email: account.email, sinceMs: account.tokenMtimeMs ?? now, refreshHash: account.refreshHash }, now).timeline
        : []
    };
  }
  const pluginDir = join(appDataDir, 'plugin_data', 'agy-powertools');
  const sshTimelinePath = join(pluginDir, 'ssh-account-timeline.json');
  const nativeTimeline = readTimelineJsonFile(join(pluginDir, 'account-timeline.json'));
  const existingSshTimeline = readTimelineJsonFile(sshTimelinePath);

  let nextSshTimeline = existingSshTimeline;
  if (account) {
    const updated = appendAccountToTimeline(
      existingSshTimeline,
      { email: account.email, sinceMs: account.tokenMtimeMs ?? now, refreshHash: account.refreshHash },
      now
    );
    nextSshTimeline = updated.timeline;
    if (updated.changed) {
      atomicWriteJsonSafe(sshTimelinePath, nextSshTimeline);
    }
  }
  return {
    account,
    timeline: mergeAccountTimelines(nativeTimeline, nextSshTimeline)
  };
}

export function sshConnectionKey(host) {
  if (typeof host?.host === 'string') return JSON.stringify([host.host, host.configFile || '']);
  return typeof host === 'string' ? host.trim() : '';
}

function trimPinnedRequests(requestsObj) {
  const keys = Object.keys(requestsObj);
  if (keys.length <= MAX_PINNED_REQUESTS_PER_HOST) return false;
  const excess = keys.length - MAX_PINNED_REQUESTS_PER_HOST;
  for (let i = 0; i < excess; i++) delete requestsObj[keys[i]];
  return true;
}

export function createSshAccountStore(dataDir) {
  const resolvedDir = typeof dataDir === 'string' && dataDir.trim() ? resolve(dataDir) : '';
  const ledgerPath = resolvedDir ? join(resolvedDir, 'ssh-accounts.json') : '';
  let loaded = false;
  const hosts = Object.create(null);

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    if (!ledgerPath) return;
    try {
      const st = lstatSync(ledgerPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 16 * 1024 * 1024) return;
      const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      const rawHosts = parsed?.hosts && typeof parsed.hosts === 'object' && !Array.isArray(parsed.hosts) ? parsed.hosts : {};
      for (const [hostKey, entry] of Object.entries(rawHosts).slice(0, MAX_LEDGER_HOSTS)) {
        const cleanHost = sshConnectionKey(hostKey);
        if (!cleanHost || !entry || typeof entry !== 'object') continue;
        const timeline = sanitizeAccountTimeline(entry.timeline);
        const requests = Object.create(null);
        if (entry.requests && typeof entry.requests === 'object' && !Array.isArray(entry.requests)) {
          for (const [reqId, rawEmail] of Object.entries(entry.requests)) {
            const cleanEmail = normalizeEmail(rawEmail);
            if (typeof reqId === 'string' && reqId && reqId.length <= 160 && cleanEmail) {
              requests[reqId] = cleanEmail;
            }
          }
          trimPinnedRequests(requests);
        }
        hosts[cleanHost] = {
          timeline,
          requests,
          lastSwitchAtMs: Number(entry.lastSwitchAtMs) || 0,
          conflicts: Array.isArray(entry.conflicts) ? entry.conflicts.filter(c => normalizeEmail(c?.fileEmail) && normalizeEmail(c?.windowEmail) && Number.isFinite(c.fromMs)).slice(-MAX_TIMELINE_ENTRIES) : [],
          updatedAtMs: Number.isFinite(entry.updatedAtMs) ? entry.updatedAtMs : 0
        };
      }
    } catch { /* Missing or unreadable ledger starts empty. */ }
  }

  function save() {
    if (!ledgerPath) return;
    const keys = Object.keys(hosts);
    if (keys.length > MAX_LEDGER_HOSTS) {
      keys.sort((a, b) => (hosts[a]?.updatedAtMs || 0) - (hosts[b]?.updatedAtMs || 0));
      for (let i = 0; i < keys.length - MAX_LEDGER_HOSTS; i++) delete hosts[keys[i]];
    }
    atomicWriteJsonSafe(ledgerPath, { version: LEDGER_VERSION, hosts });
  }

  function timelineFor(host) {
    ensureLoaded();
    return hosts[sshConnectionKey(host)]?.timeline || [];
  }

  return {
    observe(host, {
      remoteAccount = null,
      remoteAccountTimeline = null,
      windowEmail = '',
      windowStartedAtMs = 0,
      switchApplied = false,
      requests = null,
      now = Date.now()
    } = {}) {
      const cleanHost = sshConnectionKey(host);
      if (!cleanHost) return { email: '', timeline: [] };
      const cleanRemote = sanitizeRemoteAccount(remoteAccount);
      ensureLoaded();
      const record = hosts[cleanHost] || { timeline: [], requests: Object.create(null), conflicts: [], lastSwitchAtMs: 0, updatedAtMs: 0 };
      // A renderer that predates an applied switch can keep reporting its cached user.
      const staleWindow = record.lastSwitchAtMs && !(windowStartedAtMs > record.lastSwitchAtMs);
      const cleanWindow = switchApplied || !staleWindow ? normalizeEmail(windowEmail) : '';
      const prevTimelineJson = JSON.stringify(record.timeline);
      let changed = false;
      if (switchApplied) {
        record.lastSwitchAtMs = now;
        changed = true;
      }

      // Remember intervals where the live account disagreed with the file. A token
      // refresh can advance its mtime without changing the stale email inside it.
      let conflict = record.conflicts.at(-1);
      if (conflict && conflict.untilMs == null &&
          (switchApplied || (cleanWindow && cleanWindow !== conflict.windowEmail) ||
           (cleanRemote && cleanRemote.email !== conflict.fileEmail) || (cleanWindow && cleanWindow === cleanRemote?.email))) {
        conflict.untilMs = now;
        changed = true;
      }
      if (cleanWindow && cleanRemote && cleanRemote.email !== cleanWindow && (!conflict || conflict.untilMs != null)) {
        conflict = { fileEmail: cleanRemote.email, windowEmail: cleanWindow, fromMs: now };
        record.conflicts.push(conflict);
        record.conflicts = record.conflicts.slice(-MAX_TIMELINE_ENTRIES);
        changed = true;
      }
      const cleanRemoteTimeline = sanitizeAccountTimeline(remoteAccountTimeline).filter(entry =>
        !record.conflicts.some(c => entry.email === c.fileEmail && entry.sinceMs >= c.fromMs && (c.untilMs == null || entry.sinceMs < c.untilMs))
      );
      if (cleanRemoteTimeline.length) record.timeline = mergeAccountTimelines(record.timeline, cleanRemoteTimeline);

      const openConflict = conflict && conflict.untilMs == null;
      const useFile = cleanRemote && !(openConflict && conflict.fileEmail === cleanRemote.email);
      const observedEmail = cleanWindow || (useFile ? cleanRemote.email : '');
      if (observedEmail) {
        const corroboratedFile = useFile && cleanRemote.email === observedEmail;
        record.timeline = appendAccountToTimeline(record.timeline, {
          email: observedEmail,
          sinceMs: !switchApplied && corroboratedFile ? cleanRemote.tokenMtimeMs ?? now : now,
          refreshHash: corroboratedFile ? cleanRemote.refreshHash : ''
        }, now).timeline;
      }
      const activeEmail = record.timeline.at(-1)?.email || '';

      if (JSON.stringify(record.timeline) !== prevTimelineJson) changed = true;

      if (Array.isArray(requests) && requests.length && activeEmail) {
        const clampedNow = Number.isFinite(now) ? Math.floor(now) : Date.now();
        const prevEntry = record.timeline.length >= 2 ? record.timeline[record.timeline.length - 2] : null;
        for (const req of requests) {
          const reqId = typeof req?.id === 'string' ? req.id.trim() : '';
          if (!reqId || reqId.length > 160 || record.requests[reqId]) continue;
          const ts = Number(req?.timestampMs);
          if (!Number.isFinite(ts) || ts <= 0) continue;
          const byTimeline = resolveAccountFromTimeline(record.timeline, ts);
          if (byTimeline) {
            record.requests[reqId] = byTimeline;
            changed = true;
          } else if (
            cleanWindow && !cleanRemote && !cleanRemoteTimeline.length &&
            clampedNow - ts >= -FUTURE_SKEW_MS &&
            clampedNow - ts <= LIVE_PIN_GRACE_MS &&
            (!prevEntry || ts > prevEntry.sinceMs)
          ) {
            // Live request observed in an SSH window that lacks a standalone token file (e.g. macOS Keychain).
            record.requests[reqId] = activeEmail;
            changed = true;
          }
        }
        if (trimPinnedRequests(record.requests)) changed = true;
      }

      if (changed) {
        record.updatedAtMs = Number.isFinite(now) ? Math.floor(now) : Date.now();
        hosts[cleanHost] = record;
        save();
      } else if (!hosts[cleanHost] && (record.timeline.length || Object.keys(record.requests).length)) {
        hosts[cleanHost] = record;
      }

      return {
        email: activeEmail,
        timeline: record.timeline.map(e => ({ ...e }))
      };
    },

    resolveRequestEmail(host, request) {
      const explicit = normalizeEmail(request?.accountEmail);
      if (explicit) return explicit;
      const cleanHost = sshConnectionKey(host);
      if (!cleanHost) return '';
      ensureLoaded();
      const record = hosts[cleanHost];
      const reqId = typeof request?.id === 'string' ? request.id.trim() : '';
      if (reqId && record?.requests?.[reqId]) return record.requests[reqId];
      const timeline = timelineFor(cleanHost);
      return resolveAccountFromTimeline(timeline, Number(request?.timestampMs));
    },

    accounts(host) {
      const timeline = timelineFor(host);
      const seen = new Set();
      const out = [];
      for (let i = timeline.length - 1; i >= 0; i--) {
        const email = normalizeEmail(timeline[i]?.email);
        if (email && !seen.has(email)) {
          seen.add(email);
          out.push(email);
        }
      }
      return out;
    },

    activeEmail(host) {
      const timeline = timelineFor(host);
      return timeline.length ? normalizeEmail(timeline[timeline.length - 1].email) : '';
    }
  };
}
