import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { usageDashboard } from './analytics.mjs';
import { antigravityUserDataDir } from './paths.mjs';
import { discoverKnownSshHosts, validateSshDestination } from './ssh-remote.mjs';

export const SYNC_FORMAT = 'agy-powertools-usage-sync';
export const SYNC_SCHEMA_VERSION = 1;
export const SYNC_RETENTION_MS = 90 * 86400000;
export const SYNC_MAX_REQUESTS = 20000;
export const SYNC_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const SYNC_MAX_PEER_FILES = 64;
export const SSH_SYNC_COOLDOWN_MS = 5 * 60 * 1000;
export const FOLDER_SYNC_COOLDOWN_MS = 15 * 1000;

const DEVICE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{3,127}$/;
const PEER_FILE_RE = /^(?:device|ssh)-[a-zA-Z0-9._-]+\.json$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const WIN_DEV_NS_RE = /^[\\/]{2}[.?](?:[\\/]|$)/;
const WIN_UNC_RE = /^\\\\[^\\/?*<>|"]+[\\/][^\\/?*<>|"]+/;
const VALID_STATUSES = new Set(['success', 'error', 'recorded']);

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

function normalizeEmail(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase().slice(0, 254) : '';
}

function clampString(value, maxLen, { stripControls = false } = {}) {
  if (typeof value !== 'string') return '';
  const clean = stripControls ? value.replace(CONTROL_CHARS_RE, '') : value;
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
}

function finiteNonNeg(value, fallback = 0) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function nullableFiniteNonNeg(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function safeLstatAsync(targetPath) {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

function isDarwinSystemLink(prefix) {
  if (process.platform !== 'darwin') return false;
  return prefix === '/tmp' || prefix === '/var' || prefix === '/etc';
}

function collectAncestorChecks(targetPath, { allowRootLinkPath = '' } = {}) {
  const normalizedTarget = WIN_UNC_RE.test(targetPath) ? targetPath : resolve(targetPath);
  const uncMatch = normalizedTarget.match(/^(?:\\\\[^\\/?*<>|"]+[\\/][^\\/?*<>|"]+)/);
  const rootPrefix = uncMatch ? uncMatch[0] : parse(normalizedTarget).root;
  if (!rootPrefix) throw new Error('Sync path must be absolute');
  const rest = normalizedTarget.slice(rootPrefix.length).replace(/^[\\/]+/, '');
  const parts = rest ? rest.split(/[\\/]+/).filter(Boolean) : [];
  if (parts.includes('..')) throw new Error('Sync path cannot contain parent traversal');
  const allowedNorm = allowRootLinkPath ? resolve(allowRootLinkPath) : '';
  const prefixes = [];
  let cur = rootPrefix;
  for (const part of parts) {
    cur = join(cur, part);
    prefixes.push(cur);
  }
  return { prefixes, allowedNorm };
}

function assertNoSymlinkAncestors(targetPath, opts = {}) {
  const { prefixes, allowedNorm } = collectAncestorChecks(targetPath, opts);
  for (const prefix of prefixes) {
    const st = safeLstat(prefix);
    if (!st) break;
    if (st.isSymbolicLink()) {
      if (isDarwinSystemLink(prefix)) continue;
      if (allowedNorm && resolve(prefix) === allowedNorm) {
        const real = realpathSync.native(prefix);
        if (!statSync(real).isDirectory()) throw new Error('Allowed root junction must point to a directory');
        continue;
      }
      throw new Error('Sync target path cannot traverse a symbolic link');
    }
  }
}

async function assertNoSymlinkAncestorsAsync(targetPath, opts = {}) {
  const { prefixes, allowedNorm } = collectAncestorChecks(targetPath, opts);
  for (const prefix of prefixes) {
    const st = await safeLstatAsync(prefix);
    if (!st) break;
    if (st.isSymbolicLink()) {
      if (isDarwinSystemLink(prefix)) continue;
      if (allowedNorm && resolve(prefix) === allowedNorm) {
        const real = await realpath(prefix);
        if (!(await stat(real)).isDirectory()) throw new Error('Allowed root junction must point to a directory');
        continue;
      }
      throw new Error('Sync target path cannot traverse a symbolic link');
    }
  }
}

export function sanitizeDeviceName(raw, fallback = 'local-device') {
  const clean = String(raw || '').replace(CONTROL_CHARS_RE, '').trim().slice(0, 64);
  if (clean) return clean;
  const fb = String(fallback || 'local-device').replace(CONTROL_CHARS_RE, '').trim().slice(0, 64);
  return fb || 'local-device';
}

export function ensureDeviceIdentity(dataDir, { deviceName = '', env = process.env, hostnameFn = hostname, create = true } = {}) {
  const resolvedDataDir = resolve(dataDir);
  const filePath = join(resolvedDataDir, 'device.json');
  let record = null;
  try {
    const st = safeLstat(filePath);
    if (st && st.isFile() && !st.isSymbolicLink()) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed.deviceId === 'string' && DEVICE_ID_RE.test(parsed.deviceId)) {
        record = {
          deviceId: parsed.deviceId,
          createdAtMs: Number.isFinite(parsed.createdAtMs) ? parsed.createdAtMs : Date.now()
        };
      }
    }
  } catch { /* Regenerate device.json when missing or corrupted. */ }

  if (!record && create) {
    record = { deviceId: randomUUID(), createdAtMs: Date.now() };
    const tempPath = join(resolvedDataDir, `.device-${randomUUID()}.tmp`);
    try {
      const geminiRoot = resolve(resolvedDataDir, '..', '..');
      const allowRoot = process.platform === 'win32' && safeLstat(geminiRoot)?.isSymbolicLink() ? geminiRoot : '';
      assertNoSymlinkAncestors(resolvedDataDir, { allowRootLinkPath: allowRoot });
      mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
      writeFileSync(tempPath, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(tempPath, filePath);
    } catch { /* Non-fatal if profile directory is read-only. */ }
    finally { try { rmSync(tempPath, { force: true }); } catch {} }
  }

  let hostDefault = 'local-device';
  try { hostDefault = sanitizeDeviceName(hostnameFn(), 'local-device'); } catch {}
  const envName = typeof env?.AGY_POWERTOOLS_DEVICE_NAME === 'string' ? env.AGY_POWERTOOLS_DEVICE_NAME : '';
  const defaultDeviceName = sanitizeDeviceName(envName || hostDefault, 'local-device');
  const resolvedName = sanitizeDeviceName(deviceName || defaultDeviceName, defaultDeviceName);

  return {
    deviceId: record?.deviceId || '',
    deviceName: resolvedName,
    defaultDeviceName,
    createdAtMs: record?.createdAtMs || 0
  };
}

export function resolveSyncDir(rawSyncDir, { home = homedir(), env = process.env } = {}) {
  const candidate = typeof rawSyncDir === 'string' && rawSyncDir.trim()
    ? rawSyncDir.trim()
    : (typeof env?.AGY_POWERTOOLS_SYNC_DIR === 'string' ? env.AGY_POWERTOOLS_SYNC_DIR.trim() : '');
  if (!candidate || CONTROL_CHARS_RE.test(candidate)) return '';
  if (WIN_DEV_NS_RE.test(candidate)) return '';
  if (candidate.split(/[\\/]+/).includes('..')) return '';

  let expanded = candidate;
  if (candidate === '~') {
    expanded = home;
  } else if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    expanded = join(home, candidate.slice(2));
  }
  if (!expanded || CONTROL_CHARS_RE.test(expanded) || WIN_DEV_NS_RE.test(expanded)) return '';
  if (expanded.split(/[\\/]+/).includes('..')) return '';

  if (WIN_UNC_RE.test(expanded)) {
    return expanded.replace(/[\\/]+$/, '') || expanded;
  }
  if (!isAbsolute(expanded)) return '';
  return resolve(expanded);
}

export function parseSyncSshHosts(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const seen = new Set();
  const hosts = [];
  for (const part of raw.split(/[,;\s]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const valid = validateSshDestination(trimmed);
      if (!seen.has(valid)) {
        seen.add(valid);
        hosts.push(valid);
        if (hosts.length >= 16) break;
      }
    } catch { /* Skip invalid SSH host entry. */ }
  }
  return hosts;
}

export function sanitizePeerRequest(r, { deviceId, deviceName, cutoff = 0 } = {}) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const id = clampString(r.id, 160, { stripControls: true }).trim();
  if (!id) return null;
  const timestampMs = Number.isFinite(r.timestampMs) && r.timestampMs >= cutoff ? r.timestampMs : null;
  if (timestampMs === null) return null;

  const rawRetryErrors = Array.isArray(r.retryErrors) ? r.retryErrors : [];
  const retryErrors = [];
  for (const item of rawRetryErrors) {
    if (typeof item !== 'string') continue;
    retryErrors.push(clampString(item, 256));
    if (retryErrors.length >= 8) break;
  }

  const rawCacheHit = Number.isFinite(r.cacheHitPercent) && r.cacheHitPercent >= 0 && r.cacheHitPercent <= 100
    ? Number(r.cacheHitPercent.toFixed(1))
    : null;

  return {
    id,
    conversationId: clampString(r.conversationId, 160, { stripControls: true }).trim(),
    stepIndex: Number.isInteger(r.stepIndex) && r.stepIndex >= 0 ? r.stepIndex : null,
    timestampMs,
    model: clampString(r.model, 128, { stripControls: true }).trim(),
    role: clampString(r.role, 32, { stripControls: true }).trim(),
    inputTokens: finiteNonNeg(r.inputTokens, 0),
    cacheReadTokens: finiteNonNeg(r.cacheReadTokens, 0),
    outputTokens: finiteNonNeg(r.outputTokens, 0),
    cacheHitPercent: rawCacheHit,
    thinkingTokens: finiteNonNeg(r.thinkingTokens, 0),
    responseTokens: finiteNonNeg(r.responseTokens, 0),
    ttftMs: nullableFiniteNonNeg(r.ttftMs),
    streamingMs: nullableFiniteNonNeg(r.streamingMs),
    durationMs: nullableFiniteNonNeg(r.durationMs),
    tpsDurationMs: nullableFiniteNonNeg(r.tpsDurationMs),
    tps: nullableFiniteNonNeg(r.tps),
    wholeTps: nullableFiniteNonNeg(r.wholeTps),
    tpsMode: r.tpsMode === 'stream' || r.tpsMode === 'whole' ? r.tpsMode : null,
    error: clampString(r.error, 512),
    status: VALID_STATUSES.has(r.status) ? r.status : 'recorded',
    retries: Number.isInteger(r.retries) && r.retries >= 0 ? Math.min(r.retries, 1000) : 0,
    retryErrors,
    accountEmail: normalizeEmail(r.accountEmail),
    deviceId: clampString(deviceId, 128, { stripControls: true }),
    deviceName: sanitizeDeviceName(deviceName, deviceId),
    isRemotePeer: true
  };
}

export function preparePeerRequests(requests = [], { deviceId, deviceName, emailAt, fallbackEmail = '', privacyMode = false, now = Date.now() } = {}) {
  const cutoff = now - SYNC_RETENTION_MS;
  const fallback = normalizeEmail(fallbackEmail);
  const out = [];
  for (const r of Array.isArray(requests) ? requests : []) {
    if (!r || typeof r.id !== 'string' || !r.id) continue;
    if (!Number.isFinite(r.timestampMs) || r.timestampMs < cutoff) continue;
    const resolvedEmail = normalizeEmail(r.accountEmail)
      || (typeof emailAt === 'function' ? normalizeEmail(emailAt(r.timestampMs)) : '')
      || fallback;
    const rawConvId = typeof r.conversationId === 'string' ? r.conversationId : '';
    const conversationId = privacyMode
      ? (rawConvId ? `anon-${sha256Hex(`conv:${rawConvId}`).slice(0, 16)}` : '')
      : clampString(rawConvId, 160, { stripControls: true }).trim();
    out.push({
      id: clampString(r.id, 160, { stripControls: true }).trim(),
      conversationId,
      stepIndex: Number.isInteger(r.stepIndex) && r.stepIndex >= 0 ? r.stepIndex : null,
      timestampMs: r.timestampMs,
      model: clampString(r.model, 128, { stripControls: true }).trim(),
      role: clampString(r.role, 32, { stripControls: true }).trim(),
      inputTokens: finiteNonNeg(r.inputTokens, 0),
      cacheReadTokens: finiteNonNeg(r.cacheReadTokens, 0),
      outputTokens: finiteNonNeg(r.outputTokens, 0),
      cacheHitPercent: Number.isFinite(r.cacheHitPercent) ? r.cacheHitPercent : null,
      thinkingTokens: finiteNonNeg(r.thinkingTokens, 0),
      responseTokens: finiteNonNeg(r.responseTokens, 0),
      ttftMs: nullableFiniteNonNeg(r.ttftMs),
      streamingMs: nullableFiniteNonNeg(r.streamingMs),
      durationMs: nullableFiniteNonNeg(r.durationMs),
      tpsDurationMs: nullableFiniteNonNeg(r.tpsDurationMs),
      tps: nullableFiniteNonNeg(r.tps),
      wholeTps: nullableFiniteNonNeg(r.wholeTps),
      tpsMode: r.tpsMode === 'stream' || r.tpsMode === 'whole' ? r.tpsMode : null,
      error: privacyMode ? '' : clampString(r.error, 512),
      status: VALID_STATUSES.has(r.status) ? r.status : 'recorded',
      retries: Number.isInteger(r.retries) && r.retries >= 0 ? Math.min(r.retries, 1000) : 0,
      retryErrors: privacyMode ? [] : (Array.isArray(r.retryErrors) ? r.retryErrors.filter(e => typeof e === 'string').slice(0, 8).map(e => clampString(e, 256)) : []),
      accountEmail: resolvedEmail,
      deviceId,
      deviceName
    });
  }
  return out.sort((a, b) => b.timestampMs - a.timestampMs).slice(0, SYNC_MAX_REQUESTS);
}

export function buildPeerSnapshot({ deviceId, deviceName, kind = 'device', privacyMode = false, requests = [], now = Date.now() }) {
  const cleanRequests = Array.isArray(requests) ? requests : [];
  const contentSig = sha256Hex(JSON.stringify({
    format: SYNC_FORMAT,
    schemaVersion: SYNC_SCHEMA_VERSION,
    kind,
    deviceId,
    deviceName,
    privacyMode: Boolean(privacyMode),
    requests: cleanRequests
  }));
  return {
    format: SYNC_FORMAT,
    schemaVersion: SYNC_SCHEMA_VERSION,
    kind,
    deviceId,
    deviceName,
    privacyMode: Boolean(privacyMode),
    updatedAtMs: now,
    contentSig,
    requests: cleanRequests
  };
}

export function writePeerSnapshot(targetDir, fileName, snapshot, { allowRootLinkPath = '' } = {}) {
  if (!targetDir || !PEER_FILE_RE.test(fileName)) throw new Error('Invalid sync snapshot path');
  assertNoSymlinkAncestors(targetDir, { allowRootLinkPath });
  mkdirSync(targetDir, { recursive: true });
  const dirStat = safeLstat(targetDir);
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('Sync target directory cannot be a symbolic link');
  }
  const filePath = join(targetDir, fileName);
  const existingStat = safeLstat(filePath);
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new Error('Sync snapshot target is not a regular file');
    }
    try {
      const existing = JSON.parse(readFileSync(filePath, 'utf8'));
      if (existing?.contentSig && existing.contentSig === snapshot.contentSig) {
        return { written: false, path: filePath, contentSig: snapshot.contentSig };
      }
    } catch { /* Overwrite unreadable or outdated snapshot. */ }
  }

  const serialized = JSON.stringify(snapshot);
  const tempPath = join(targetDir, `.${fileName}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, serialized, { flag: 'wx', mode: 0o600 });
    try {
      renameSync(tempPath, filePath);
    } catch (error) {
      if (!['EPERM', 'EXDEV', 'EACCES'].includes(error?.code)) throw error;
      if (safeLstat(filePath)?.isSymbolicLink()) throw new Error('Sync snapshot target cannot be a symbolic link');
      writeFileSync(filePath, serialized, { mode: 0o600 });
    }
    return { written: true, path: filePath, contentSig: snapshot.contentSig };
  } finally {
    try { rmSync(tempPath, { force: true }); } catch {}
  }
}

export async function writePeerSnapshotAsync(targetDir, fileName, snapshot, { allowRootLinkPath = '' } = {}) {
  if (!targetDir || !PEER_FILE_RE.test(fileName)) throw new Error('Invalid sync snapshot path');
  await assertNoSymlinkAncestorsAsync(targetDir, { allowRootLinkPath });
  await mkdir(targetDir, { recursive: true });
  const dirStat = await safeLstatAsync(targetDir);
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('Sync target directory cannot be a symbolic link');
  }
  const filePath = join(targetDir, fileName);
  const existingStat = await safeLstatAsync(filePath);
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new Error('Sync snapshot target is not a regular file');
    }
    try {
      const existing = JSON.parse(await readFile(filePath, 'utf8'));
      if (existing?.contentSig && existing.contentSig === snapshot.contentSig) {
        return { written: false, path: filePath, contentSig: snapshot.contentSig };
      }
    } catch { /* Overwrite unreadable or outdated snapshot. */ }
  }

  const serialized = JSON.stringify(snapshot);
  const tempPath = join(targetDir, `.${fileName}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, serialized, { flag: 'wx', mode: 0o600 });
    try {
      await rename(tempPath, filePath);
    } catch (error) {
      if (!['EPERM', 'EXDEV', 'EACCES'].includes(error?.code)) throw error;
      if ((await safeLstatAsync(filePath))?.isSymbolicLink()) throw new Error('Sync snapshot target cannot be a symbolic link');
      await writeFile(filePath, serialized, { mode: 0o600 });
    }
    return { written: true, path: filePath, contentSig: snapshot.contentSig };
  } finally {
    try { await rm(tempPath, { force: true }); } catch {}
  }
}

function parsePeerPayload(payload, fallbackMtimeMs, { excludeDeviceIds, cutoff }) {
  if (
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    payload.format !== SYNC_FORMAT ||
    payload.schemaVersion !== SYNC_SCHEMA_VERSION ||
    typeof payload.deviceId !== 'string' ||
    !DEVICE_ID_RE.test(payload.deviceId) ||
    !Array.isArray(payload.requests)
  ) {
    return null;
  }
  if (excludeDeviceIds.has(payload.deviceId)) return null;
  const updatedAtMs = Number.isFinite(payload.updatedAtMs) ? payload.updatedAtMs : fallbackMtimeMs;
  const peerName = sanitizeDeviceName(payload.deviceName, payload.deviceId);
  const peerKind = payload.kind === 'ssh' ? 'ssh' : 'device';
  const validRequests = [];
  for (const r of payload.requests) {
    const clean = sanitizePeerRequest(r, { deviceId: payload.deviceId, deviceName: peerName, cutoff });
    if (!clean) continue;
    validRequests.push(clean);
    if (validRequests.length >= SYNC_MAX_REQUESTS) break;
  }
  return {
    deviceId: payload.deviceId,
    deviceName: peerName,
    kind: peerKind,
    isLocal: false,
    privacyMode: Boolean(payload.privacyMode),
    updatedAtMs,
    requestCount: validRequests.length,
    requests: validRequests
  };
}

function buildPeerSummaryResult(byDevice) {
  const peers = [];
  const requests = [];
  const sortedPeers = [...byDevice.values()].sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0) || a.deviceName.localeCompare(b.deviceName));
  for (const peer of sortedPeers) {
    peers.push({
      deviceId: peer.deviceId,
      deviceName: peer.deviceName,
      kind: peer.kind,
      isLocal: false,
      privacyMode: peer.privacyMode,
      updatedAtMs: peer.updatedAtMs,
      requestCount: peer.requestCount
    });
    requests.push(...peer.requests);
  }
  return { peers, requests };
}

export function readPeerSnapshots(dirs = [], { excludeDeviceIds = new Set(), fileCache = null, now = Date.now(), maxFilesPerDir = SYNC_MAX_PEER_FILES } = {}) {
  const cutoff = now - SYNC_RETENTION_MS;
  const seenDirs = new Set();
  const byDevice = new Map();

  for (const rawDir of Array.isArray(dirs) ? dirs : []) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) continue;
    const dir = WIN_UNC_RE.test(rawDir.trim()) ? rawDir.trim().replace(/[\\/]+$/, '') : resolve(rawDir.trim());
    const dirKey = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);

    let entries;
    try {
      const dirStat = safeLstat(dir);
      if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
      entries = readdirSync(dir);
    } catch {
      continue;
    }

    let fileCount = 0;
    for (const fileName of entries) {
      if (!PEER_FILE_RE.test(fileName)) continue;
      if (++fileCount > maxFilesPerDir) break;
      const filePath = join(dir, fileName);
      try {
        const st = safeLstat(filePath);
        if (!st || !st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > SYNC_MAX_FILE_BYTES) continue;
        const stamp = `${st.mtimeMs}:${st.size}`;
        let peer = null;
        const cached = fileCache?.get(filePath);
        if (cached && cached.stamp === stamp) {
          peer = cached.peer;
        } else {
          const payload = JSON.parse(readFileSync(filePath, 'utf8'));
          peer = parsePeerPayload(payload, st.mtimeMs, { excludeDeviceIds, cutoff });
          if (peer && fileCache) fileCache.set(filePath, { stamp, peer });
        }
        if (!peer || excludeDeviceIds.has(peer.deviceId)) continue;
        const existing = byDevice.get(peer.deviceId);
        if (existing && existing.updatedAtMs >= peer.updatedAtMs) continue;
        byDevice.set(peer.deviceId, peer);
      } catch { /* Ignore unreadable or malformed peer snapshot files. */ }
    }
  }

  return buildPeerSummaryResult(byDevice);
}

export async function readPeerSnapshotsAsync(dirs = [], { excludeDeviceIds = new Set(), fileCache = null, now = Date.now(), maxFilesPerDir = SYNC_MAX_PEER_FILES } = {}) {
  const cutoff = now - SYNC_RETENTION_MS;
  const seenDirs = new Set();
  const byDevice = new Map();

  for (const rawDir of Array.isArray(dirs) ? dirs : []) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) continue;
    const dir = WIN_UNC_RE.test(rawDir.trim()) ? rawDir.trim().replace(/[\\/]+$/, '') : resolve(rawDir.trim());
    const dirKey = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);

    let entries;
    try {
      const dirStat = await safeLstatAsync(dir);
      if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
      entries = await readdir(dir);
    } catch {
      continue;
    }

    let fileCount = 0;
    for (const fileName of entries) {
      if (!PEER_FILE_RE.test(fileName)) continue;
      if (++fileCount > maxFilesPerDir) break;
      const filePath = join(dir, fileName);
      try {
        const st = await safeLstatAsync(filePath);
        if (!st || !st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > SYNC_MAX_FILE_BYTES) continue;
        const stamp = `${st.mtimeMs}:${st.size}`;
        let peer = null;
        const cached = fileCache?.get(filePath);
        if (cached && cached.stamp === stamp) {
          peer = cached.peer;
        } else {
          const payload = JSON.parse(await readFile(filePath, 'utf8'));
          peer = parsePeerPayload(payload, st.mtimeMs, { excludeDeviceIds, cutoff });
          if (peer && fileCache) fileCache.set(filePath, { stamp, peer });
        }
        if (!peer || excludeDeviceIds.has(peer.deviceId)) continue;
        const existing = byDevice.get(peer.deviceId);
        if (existing && existing.updatedAtMs >= peer.updatedAtMs) continue;
        byDevice.set(peer.deviceId, peer);
      } catch { /* Ignore unreadable or malformed peer snapshot files. */ }
    }
  }

  return buildPeerSummaryResult(byDevice);
}

function summarizeDaysAndErrors(requests) {
  const days = new Map();
  for (const r of requests) {
    if (!r.timestampMs) continue;
    const date = new Date(r.timestampMs);
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const bucket = days.get(key) || { date: key, tokens: 0, requests: 0 };
    bucket.tokens += (r.inputTokens || 0) + (r.cacheReadTokens || 0) + (r.outputTokens || 0);
    bucket.requests += 1;
    days.set(key, bucket);
  }
  const errors = requests.filter(r => r.status === 'error' && r.error);
  return {
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    errors
  };
}

function sshPeerDeviceId(host) {
  const slug = String(host || 'ssh')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'host';
  return `ssh-${slug}-${sha256Hex(host).slice(0, 8)}`;
}

export function buildAgentSyncPrompt({ syncDir = '', sshHosts = [], privacyMode = false } = {}) {
  const cleanDir = typeof syncDir === 'string' ? syncDir.trim() : '';
  const cleanHosts = Array.isArray(sshHosts) ? sshHosts.filter(Boolean) : parseSyncSshHosts(String(sshHosts || ''));
  const parts = [
    'Configure Agy Powertools multi-device usage sync on this machine.',
    'First read ~/.gemini/config/plugins/agy-powertools/docs/SYNC_AGENT.md (or docs/SYNC_AGENT.md in the repo).',
    'Then run ~/.gemini/config/plugins/agy-powertools/scripts/sync.mjs init --enable'
  ];
  if (cleanDir) parts.push(`--dir "${cleanDir}"`);
  if (cleanHosts.length) parts.push(`--ssh "${cleanHosts.join(', ')}"`);
  if (privacyMode) parts.push('--privacy on');
  parts.push('using local Node.js (>= 22.13) or Antigravity agy-node.');
  if (!cleanDir) parts.push('Ask me for the shared sync folder path (OneDrive, Syncthing, or NAS SMB share) if needed.');
  parts.push('Keep all other plugins, accounts, and chats intact, verify with sync.mjs status --json, and show me the detected devices.');
  return parts.join(' ');
}

export function formatSyncWriteError(err, dir = '') {
  const code = err?.code;
  const label = dir || 'syncDir';
  if (code === 'EPERM' || code === 'EACCES' || code === 'EROFS') {
    return `Sync folder is read-only (peer reading still active): ${label}`;
  }
  if (code === 'ENOENT' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ETIMEDOUT' || code === 'ENETUNREACH') {
    return `Sync folder unavailable (offline or unmounted): ${label}`;
  }
  return err?.message || String(err);
}

export function createUsageSyncCoordinator({
  dataDir,
  appDataDirGetter,
  settingsGetter,
  quotaTracker,
  remoteBridge,
  env = process.env,
  hostnameFn = hostname,
  home = homedir(),
  userDataDir = antigravityUserDataDir({ env, home }),
  discoverSshHosts = discoverKnownSshHosts,
  folderSyncCooldownMs = FOLDER_SYNC_COOLDOWN_MS
} = {}) {
  const resolvedDataDir = resolve(dataDir);
  const localPeersDir = join(resolvedDataDir, 'sync-peers');
  const allowDataDirRootLink = (() => {
    const geminiRoot = resolve(resolvedDataDir, '..', '..');
    return process.platform === 'win32' && safeLstat(geminiRoot)?.isSymbolicLink() ? geminiRoot : '';
  })();
  const peerFileCache = new Map();
  let cachedPeerResult = { peers: [], requests: [] };
  let lastSyncedAtMs = 0;
  let lastFolderSyncAtMs = 0;
  let lastSshSyncAtMs = 0;
  let lastError = '';
  let lastExportedKey = '';
  let lastExportedSig = '';
  let sshSyncPromise = null;
  let folderSyncPromise = null;

  const currentContext = ({ createIdentity = true } = {}) => {
    const curSettings = typeof settingsGetter === 'function' ? (settingsGetter() || {}) : {};
    const enabled = Boolean(curSettings.syncEnabled);
    const identity = ensureDeviceIdentity(resolvedDataDir, {
      deviceName: curSettings.syncDeviceName || '',
      env,
      hostnameFn,
      create: createIdentity && enabled
    });
    const resolvedSyncDir = resolveSyncDir(curSettings.syncDir || '', { home, env });
    const sshHosts = parseSyncSshHosts(curSettings.syncSshHosts || '');
    return {
      curSettings,
      identity,
      resolvedSyncDir,
      sshHosts,
      enabled,
      privacyMode: Boolean(curSettings.syncPrivacyMode)
    };
  };

  const prepareLocalSnapshot = ({ localRequests, ctx, fallbackEmail = '', now = Date.now(), forceWrite = false }) => {
    if (!ctx.resolvedSyncDir || !ctx.identity.deviceId) return { skipped: true };
    const prepared = preparePeerRequests(localRequests, {
      deviceId: ctx.identity.deviceId,
      deviceName: ctx.identity.deviceName,
      emailAt: ts => quotaTracker?.emailAt?.(ts) || '',
      fallbackEmail,
      privacyMode: ctx.privacyMode,
      now
    });
    const snapshot = buildPeerSnapshot({
      deviceId: ctx.identity.deviceId,
      deviceName: ctx.identity.deviceName,
      kind: 'device',
      privacyMode: ctx.privacyMode,
      requests: prepared,
      now
    });
    const fileName = `device-${ctx.identity.deviceId}.json`;
    const targetKey = `${ctx.resolvedSyncDir}::${fileName}`;
    if (!forceWrite && targetKey === lastExportedKey && snapshot.contentSig === lastExportedSig) {
      return {
        skipped: true,
        result: { written: false, path: join(ctx.resolvedSyncDir, fileName), contentSig: snapshot.contentSig, cached: true }
      };
    }
    return { skipped: false, fileName, targetKey, snapshot };
  };

  const exportLocalSnapshotAsync = async ({ localRequests, ctx, fallbackEmail = '', now = Date.now(), forceWrite = false }) => {
    const prep = prepareLocalSnapshot({ localRequests, ctx, fallbackEmail, now, forceWrite });
    if (prep.skipped) return prep.result || { written: false, skipped: true };
    try {
      const res = await writePeerSnapshotAsync(ctx.resolvedSyncDir, prep.fileName, prep.snapshot);
      lastExportedKey = prep.targetKey;
      lastExportedSig = prep.snapshot.contentSig;
      return res;
    } catch (err) {
      lastExportedKey = '';
      lastExportedSig = '';
      throw err;
    }
  };

  const collectSshPeers = async ({ ctx, activeEmail = '', forceDashboard = true, allowEmailAttribution = true } = {}) => {
    if (!ctx.sshHosts.length || !remoteBridge || typeof remoteBridge.dashboard !== 'function') return [];
    if (sshSyncPromise) return sshSyncPromise;
    sshSyncPromise = (async () => {
      const collected = [];
      const errors = [];
      for (const host of ctx.sshHosts) {
        try {
          const remoteDash = await remoteBridge.dashboard(host, { force: forceDashboard });
          const deviceId = sshPeerDeviceId(host);
          const deviceName = sanitizeDeviceName(host, deviceId);
          const now = Date.now();
          const prepared = preparePeerRequests(remoteDash?.requests || [], {
            deviceId,
            deviceName,
            emailAt: allowEmailAttribution ? (ts => quotaTracker?.emailAt?.(ts) || '') : null,
            fallbackEmail: allowEmailAttribution ? activeEmail : '',
            privacyMode: ctx.privacyMode,
            now
          });
          const snapshot = buildPeerSnapshot({
            deviceId,
            deviceName,
            kind: 'ssh',
            privacyMode: ctx.privacyMode,
            requests: prepared,
            now
          });
          const fileName = `${deviceId}.json`;
          await writePeerSnapshotAsync(localPeersDir, fileName, snapshot, { allowRootLinkPath: allowDataDirRootLink });
          if (ctx.resolvedSyncDir) {
            await writePeerSnapshotAsync(ctx.resolvedSyncDir, fileName, snapshot);
          }
          collected.push({ host, deviceId, deviceName, requestCount: prepared.length });
        } catch (err) {
          errors.push(`${host}: ${err?.message || String(err)}`);
        }
      }
      lastSshSyncAtMs = Date.now();
      if (errors.length) lastError = errors.join('; ');
      else if (collected.length) lastError = '';
      return collected;
    })();
    try {
      return await sshSyncPromise;
    } finally {
      sshSyncPromise = null;
    }
  };

  const refreshFoldersAsync = ({ localRequests, ctx, fallbackEmail = '', now = Date.now() }) => {
    if (folderSyncPromise) return folderSyncPromise;
    folderSyncPromise = (async () => {
      let exported = null;
      let writeErrMsg = '';
      try {
        exported = await exportLocalSnapshotAsync({
          localRequests,
          ctx,
          fallbackEmail,
          now,
          forceWrite: false
        });
      } catch (err) {
        writeErrMsg = formatSyncWriteError(err, ctx.resolvedSyncDir);
      }
      const excludeIds = ctx.identity.deviceId ? new Set([ctx.identity.deviceId]) : new Set();
      const peerResult = await readPeerSnapshotsAsync(
        [ctx.resolvedSyncDir, localPeersDir],
        { excludeDeviceIds: excludeIds, fileCache: peerFileCache, now: Date.now() }
      );
      cachedPeerResult = peerResult;
      lastFolderSyncAtMs = Date.now();
      lastSyncedAtMs = lastFolderSyncAtMs;
      if (writeErrMsg) lastError = writeErrMsg;
      else if (ctx.resolvedSyncDir) lastError = '';
      return { exported, peerResult };
    })().finally(() => {
      folderSyncPromise = null;
    });
    return folderSyncPromise;
  };

  const buildStatus = (ctx, peerResult, { includeDiscoveredSsh = false } = {}) => {
    let discoveredSshHosts = [];
    if (includeDiscoveredSsh) {
      try {
        discoveredSshHosts = discoverSshHosts({ userDataDir, home });
      } catch { /* Non-fatal if SSH discovery metadata is unavailable. */ }
    }
    return {
      enabled: ctx.enabled,
      deviceId: ctx.identity.deviceId,
      deviceName: ctx.identity.deviceName,
      defaultDeviceName: ctx.identity.defaultDeviceName,
      syncDir: ctx.curSettings.syncDir || '',
      resolvedSyncDir: ctx.resolvedSyncDir,
      sshHosts: ctx.sshHosts,
      discoveredSshHosts,
      privacyMode: ctx.privacyMode,
      agentPrompt: buildAgentSyncPrompt({
        syncDir: ctx.curSettings.syncDir || '',
        sshHosts: ctx.sshHosts,
        privacyMode: ctx.privacyMode
      }),
      peers: peerResult ? peerResult.peers : [],
      lastSyncedAtMs,
      lastError,
      sshSyncing: Boolean(sshSyncPromise)
    };
  };

  return {
    identity() {
      return currentContext({ createIdentity: true }).identity;
    },

    status() {
      const ctx = currentContext({ createIdentity: false });
      const excludeIds = ctx.identity.deviceId ? new Set([ctx.identity.deviceId]) : new Set();
      const peerResult = ctx.enabled
        ? readPeerSnapshots([ctx.resolvedSyncDir, localPeersDir], { excludeDeviceIds: excludeIds, fileCache: peerFileCache })
        : { peers: [], requests: [] };
      if (ctx.enabled) cachedPeerResult = peerResult;
      return buildStatus(ctx, peerResult, { includeDiscoveredSsh: true });
    },

    async refreshPeers() {
      const ctx = currentContext({ createIdentity: false });
      if (!ctx.enabled) return { peers: [], requests: [] };
      const excludeIds = ctx.identity.deviceId ? new Set([ctx.identity.deviceId]) : new Set();
      const peerResult = await readPeerSnapshotsAsync(
        [ctx.resolvedSyncDir, localPeersDir],
        { excludeDeviceIds: excludeIds, fileCache: peerFileCache }
      );
      cachedPeerResult = peerResult;
      lastFolderSyncAtMs = Date.now();
      return peerResult;
    },

    async flushPendingSync() {
      if (folderSyncPromise) await folderSyncPromise;
      if (sshSyncPromise) await sshSyncPromise;
    },

    async syncNow({
      activeEmail = '',
      forceSsh = true,
      forceDashboard = true,
      maxAgeMs,
      fallbackEmail = '',
      multiAccount = false,
      knownAccountCount = 0
    } = {}) {
      const ctx = currentContext({ createIdentity: true });
      const appDataDir = typeof appDataDirGetter === 'function' ? appDataDirGetter() : '';
      const dashOpts = Number.isFinite(maxAgeMs)
        ? { maxAgeMs }
        : { maxAgeMs: forceDashboard ? 0 : 5000 };
      const local = appDataDir ? usageDashboard(appDataDir, dashOpts) : { requests: [] };
      const now = Date.now();
      const allowAttr = !multiAccount && knownAccountCount <= 1;
      const resolvedFallbackEmail = fallbackEmail || (allowAttr ? activeEmail : '');

      let exported = null;
      const syncErrors = [];
      try {
        exported = await exportLocalSnapshotAsync({
          localRequests: local.requests,
          ctx,
          fallbackEmail: resolvedFallbackEmail,
          now,
          forceWrite: true
        });
      } catch (err) {
        syncErrors.push(formatSyncWriteError(err, ctx.resolvedSyncDir));
      }

      let sshCollected = [];
      if (forceSsh && ctx.sshHosts.length > 0) {
        sshCollected = await collectSshPeers({
          ctx,
          activeEmail,
          forceDashboard,
          allowEmailAttribution: allowAttr
        });
        if (lastError) syncErrors.push(lastError);
      }

      lastSyncedAtMs = Date.now();
      lastFolderSyncAtMs = lastSyncedAtMs;
      lastError = syncErrors.join('; ');
      const excludeIds = ctx.identity.deviceId ? new Set([ctx.identity.deviceId]) : new Set();
      const peerResult = await readPeerSnapshotsAsync(
        [ctx.resolvedSyncDir, localPeersDir],
        { excludeDeviceIds: excludeIds, fileCache: peerFileCache, now: lastSyncedAtMs }
      );
      cachedPeerResult = peerResult;
      return {
        ok: syncErrors.length === 0,
        exported,
        sshCollected,
        localRequestCount: local.requests.length,
        status: buildStatus(ctx, peerResult, { includeDiscoveredSsh: false })
      };
    },

    mergedDashboard({ force = false, maxAgeMs, activeEmail = '', multiAccount = false, knownAccountCount = 0 } = {}) {
      const dashOpts = force === true ? { maxAgeMs: 0 } : (Number.isFinite(maxAgeMs) ? { maxAgeMs } : {});
      const ctx = currentContext({ createIdentity: false });
      const appDataDir = typeof appDataDirGetter === 'function' ? appDataDirGetter() : '';
      const local = appDataDir
        ? usageDashboard(appDataDir, dashOpts)
        : { requests: [], totalRequests: 0, errors: [], totalErrors: 0, days: [], updatedAtMs: Date.now() };

      if (!ctx.enabled) {
        return {
          ...local,
          devices: [],
          localDevice: null,
          syncStatus: null
        };
      }

      const activeCtx = currentContext({ createIdentity: true });
      const now = Date.now();
      const allowAttr = !multiAccount && knownAccountCount <= 1;
      const annotatedLocal = local.requests.map(r => ({
        ...r,
        accountEmail: normalizeEmail(r.accountEmail) || normalizeEmail(quotaTracker?.emailAt?.(r.timestampMs)),
        deviceId: activeCtx.identity.deviceId,
        deviceName: activeCtx.identity.deviceName,
        isRemotePeer: false
      }));

      const localDevice = {
        deviceId: activeCtx.identity.deviceId,
        deviceName: activeCtx.identity.deviceName,
        kind: 'local',
        isLocal: true,
        requestCount: annotatedLocal.length,
        updatedAtMs: now
      };

      if (!folderSyncPromise && (lastFolderSyncAtMs === 0 || now - lastFolderSyncAtMs >= folderSyncCooldownMs)) {
        void refreshFoldersAsync({
          localRequests: annotatedLocal,
          ctx: activeCtx,
          fallbackEmail: allowAttr ? activeEmail : '',
          now
        }).catch(() => {});
      }

      if (activeCtx.sshHosts.length > 0 && now - lastSshSyncAtMs >= SSH_SYNC_COOLDOWN_MS && !sshSyncPromise) {
        void collectSshPeers({
          ctx: activeCtx,
          activeEmail,
          forceDashboard: false,
          allowEmailAttribution: allowAttr
        }).catch(() => {});
      }

      const peerResult = cachedPeerResult;
      const byId = new Map();
      for (const r of annotatedLocal) {
        byId.set(r.id, r);
      }
      for (const r of peerResult.requests) {
        if (byId.has(r.id)) continue;
        let email = normalizeEmail(r.accountEmail);
        if (!email && allowAttr) {
          email = normalizeEmail(quotaTracker?.emailAt?.(r.timestampMs)) || normalizeEmail(activeEmail);
        }
        byId.set(r.id, { ...r, accountEmail: email });
      }

      const requests = [...byId.values()].sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0));
      const { days, errors } = summarizeDaysAndErrors(requests);

      return {
        requests,
        totalRequests: requests.length,
        errors,
        totalErrors: errors.length,
        days,
        updatedAtMs: now,
        localDevice: { deviceId: activeCtx.identity.deviceId, deviceName: activeCtx.identity.deviceName },
        devices: [localDevice, ...peerResult.peers],
        syncStatus: buildStatus(activeCtx, peerResult, { includeDiscoveredSsh: false })
      };
    }
  };
}
