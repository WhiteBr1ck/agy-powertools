import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { readDatabase, walFileStamp } from './database.mjs';
import { distributionProjects, isBufferedTailFlush, projectIdentity, requestRetryErrors, resolveRequestSpeed, summarizeProjects } from './dashboard.mjs';

export { distributionProjects, projectIdentity, summarizeProjects };

const DASHBOARD_CACHE_TTL_MS = 30000;
const ACTIVE_DB_AGE_MS = 24 * 60 * 60 * 1000;
const CLI_APP_DIR_NAME = 'antigravity-cli';
const DESKTOP_APP_DIR_NAME = 'antigravity';
const GEMINI_DIR_NAME = '.gemini';
const T3_DIR_NAME = '.t3';
const T3_ACP_DIR_NAME = 'antigravity-acp';
const T3_OAUTH_TOKEN_FILE_NAME = 'antigravity-oauth-token';
const T3_SETTINGS_FILE_NAME = 'settings.json';
const T3_AUTH_CACHE_FILE_NAME = 'profile-auth-cache.json';
const T3_ALLOWED_OAUTH_TYPES = new Set(['oauth-personal', 'oauth-business']);
const MAX_T3_OAUTH_TOKEN_BYTES = 64 * 1024;
const MAX_KNOWN_T3_EMAILS = 64;

export function requestEvents(database, conversationId, generationOwners) {
  const projectName = database?.workspace?.name || '';
  const projectPath = database?.workspace?.path || '';
  const generations = (database?.generations || []).filter(g =>
    g.modelName || g.error || g.outputTokens > 0 || g.inputTokens > 0 || g.cacheReadTokens > 0);
  const knownExecutionEnum = generations.find(g => g.executionModelEnum)?.executionModelEnum || null;
  const genEvents = generations.map(g => {
    const times = g.stepIndices.map(index => database.times.get(index)).filter(Boolean);
    const created = times.map(t => t.createdMs).filter(Number.isFinite);
    const timestampMs = created.length ? Math.min(...created) : null;
    const role = g.role || (knownExecutionEnum && g.modelEnum ? (g.modelEnum === knownExecutionEnum ? 'execution' : 'planner') : '');
    // Exclude TTFT for genuine streamed responses so slow prefill/queueing doesn't distort decode speed,
    // while keeping whole-request fallback for buffered providers and extreme short-tail buffered flushes.
    const { durationMs, tpsDurationMs, tps, wholeTps, tpsMode } = resolveRequestSpeed({
      outputTokens: g.outputTokens,
      ttftMs: g.ttftMs,
      streamingMs: g.streamingMs
    });
    const stepIndex = g.stepIndices.reduce((first, index) => Number.isInteger(index) && (first == null || index < first) ? index : first, null);
    return { stepIndex, ...(generationOwners && { turnStepIndexStart: generationOwners.get(g) ?? null }),
      id: g.requestId || `${conversationId}:${g.executionId}:${g.index}:${timestampMs}:${g.modelName}`, conversationId, projectName, projectPath, timestampMs,
      model: g.modelName, role, inputTokens: g.inputTokens, cacheReadTokens: g.cacheReadTokens, outputTokens: g.outputTokens,
      cacheHitPercent: g.inputTokens + g.cacheReadTokens > 0 ? Number((g.cacheReadTokens / (g.inputTokens + g.cacheReadTokens) * 100).toFixed(1)) : null,
      thinkingTokens: g.thinkingTokens, responseTokens: g.responseTokens, ttftMs: g.ttftMs, streamingMs: g.streamingMs,
      durationMs, tpsDurationMs, tps, wholeTps, tpsMode,
      error: g.error || '', status: g.error ? 'error' : g.outputTokens > 0 ? 'success' : 'recorded', retries: g.retries, retryErrors:g.retryErrors||[] };
  });
  const checkpointEvents = (database?.checkpointRequests || []).map(cp => {
    const isCompaction = cp.isCompaction !== false;
    const { durationMs, tpsDurationMs, tps, wholeTps, tpsMode } = resolveRequestSpeed({
      outputTokens: cp.outputTokens,
      ttftMs: null,
      streamingMs: null,
      durationMs: cp.durationMs
    });
    const inputTokens = cp.inputTokens || 0;
    const cacheReadTokens = cp.cacheReadTokens || 0;
    const outputTokens = cp.outputTokens || 0;
    const totalIn = inputTokens + cacheReadTokens;
    return {
      stepIndex: cp.stepIndex,
      id: cp.requestId || `checkpoint:${conversationId}:${cp.stepIndex}:${cp.timestampMs || 0}`,
      conversationId,
      projectName,
      projectPath,
      timestampMs: cp.timestampMs ?? null,
      model: cp.modelName,
      role: isCompaction ? 'compaction' : 'checkpoint',
      kind: isCompaction ? 'compaction' : 'checkpoint',
      inputTokens,
      cacheReadTokens,
      outputTokens,
      cacheHitPercent: totalIn > 0 ? Number((cacheReadTokens / totalIn * 100).toFixed(1)) : null,
      thinkingTokens: cp.thinkingTokens || 0,
      responseTokens: cp.responseTokens || 0,
      ttftMs: null,
      streamingMs: null,
      durationMs,
      tpsDurationMs,
      tps,
      wholeTps,
      tpsMode,
      error: '',
      status: outputTokens > 0 ? 'success' : 'recorded',
      retries: 0,
      retryErrors: []
    };
  });
  if (!checkpointEvents.length) return genEvents;
  return genEvents.concat(checkpointEvents).sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0) || (a.stepIndex ?? 0) - (b.stepIndex ?? 0));
}

const normalizeDirKey = dir => (process.platform === 'win32' ? dir.toLowerCase() : dir);

function isStrictDirectory(dirPath) {
  try {
    return lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

const lastKnownT3Emails = new Map();
const persistedT3Emails = new Map();

function rememberT3Email(dirKey, email, cacheDir = '', allowWrite = false) {
  lastKnownT3Emails.delete(dirKey);
  if (lastKnownT3Emails.size >= MAX_KNOWN_T3_EMAILS) {
    lastKnownT3Emails.delete(lastKnownT3Emails.keys().next().value);
  }
  lastKnownT3Emails.set(dirKey, email);
  if (!allowWrite || !cacheDir || persistedT3Emails.get(cacheDir) === email) return;
  if (!email && !existsSync(cacheDir)) return;
  const authCachePath = join(cacheDir, T3_AUTH_CACHE_FILE_NAME);
  const temp = join(cacheDir, `profile-auth-${randomUUID()}.tmp`);
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify({ accountEmail: email }), { flag: 'wx', mode: 0o600 });
    renameSync(temp, authCachePath);
    persistedT3Emails.delete(cacheDir);
    if (persistedT3Emails.size >= MAX_KNOWN_T3_EMAILS) {
      persistedT3Emails.delete(persistedT3Emails.keys().next().value);
    }
    persistedT3Emails.set(cacheDir, email);
  } catch { /* Non-fatal if primary cache dir is read-only. */ }
  finally { try { rmSync(temp, { force: true }); } catch {} }
}

function normalizeAccountEmail(raw) {
  if (typeof raw !== 'string') return '';
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 254 || /\s/.test(email) || /[\u0000-\u001f\u007f]/.test(email)) return '';
  const atIndex = email.indexOf('@');
  if (atIndex <= 0 || atIndex !== email.lastIndexOf('@') || atIndex >= email.length - 1) return '';
  return email;
}

function inspectT3AuthSettings(dataDir) {
  const settingsPath = join(dataDir, T3_SETTINGS_FILE_NAME);
  let stat;
  try {
    stat = lstatSync(settingsPath);
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? 'allow' : 'transient';
  }
  if (!stat.isFile() || stat.size > MAX_T3_OAUTH_TOKEN_BYTES) return 'deny';
  if (stat.size === 0) return 'transient';
  let raw;
  try {
    raw = readFileSync(settingsPath, 'utf8');
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? 'allow' : 'transient';
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'transient';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'deny';
  if (!('auth' in parsed) || parsed.auth === undefined) return 'allow';
  if (!parsed.auth || typeof parsed.auth !== 'object' || Array.isArray(parsed.auth)) return 'deny';
  if (!('type' in parsed.auth) || parsed.auth.type === undefined) return 'allow';
  if (typeof parsed.auth.type !== 'string') return 'deny';
  return T3_ALLOWED_OAUTH_TYPES.has(parsed.auth.type.trim()) ? 'allow' : 'deny';
}

function readFallbackArchiveEmail(cacheDir) {
  if (!cacheDir) return '';
  const archivePath = join(cacheDir, 'usage-history-cache.json');
  try {
    const stat = lstatSync(archivePath);
    if (!stat.isFile() || stat.size <= 0) return '';
    const records = JSON.parse(readFileSync(archivePath, 'utf8'));
    if (!Array.isArray(records) || !records.length) return '';
    return normalizeAccountEmail(records[0]?.accountEmail);
  } catch {
    return '';
  }
}

function readPersistedT3AuthEmail(cacheDir) {
  if (!cacheDir) return null;
  const authCachePath = join(cacheDir, T3_AUTH_CACHE_FILE_NAME);
  try {
    const stat = lstatSync(authCachePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 4096) return null;
    const parsed = JSON.parse(readFileSync(authCachePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.accountEmail !== 'string') {
      return null;
    }
    if (parsed.accountEmail === '') return '';
    return normalizeAccountEmail(parsed.accountEmail) || null;
  } catch {
    return null;
  }
}

function resolveTransientT3Email(dirKey, cacheDir) {
  if (lastKnownT3Emails.has(dirKey)) return lastKnownT3Emails.get(dirKey);
  const persisted = readPersistedT3AuthEmail(cacheDir);
  if (persisted !== null) {
    rememberT3Email(dirKey, persisted);
    return persisted;
  }
  const fromArchive = readFallbackArchiveEmail(cacheDir);
  if (fromArchive) rememberT3Email(dirKey, fromArchive);
  return fromArchive;
}

function readT3ProfileEmail(dataDir, cacheDir = '', { allowWrite = false } = {}) {
  const dirKey = normalizeDirKey(dataDir);
  const authMode = inspectT3AuthSettings(dataDir);
  if (authMode === 'deny') {
    rememberT3Email(dirKey, '', cacheDir, allowWrite);
    return '';
  }
  if (authMode === 'transient') {
    return resolveTransientT3Email(dirKey, cacheDir);
  }
  const tokenPath = join(dataDir, T3_OAUTH_TOKEN_FILE_NAME);
  let stat;
  try {
    stat = lstatSync(tokenPath);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) {
      rememberT3Email(dirKey, '', cacheDir, allowWrite);
      return '';
    }
    return resolveTransientT3Email(dirKey, cacheDir);
  }
  if (!stat.isFile() || stat.size > MAX_T3_OAUTH_TOKEN_BYTES) {
    rememberT3Email(dirKey, '', cacheDir, allowWrite);
    return '';
  }
  if (stat.size === 0) {
    return resolveTransientT3Email(dirKey, cacheDir);
  }
  let raw;
  try {
    raw = readFileSync(tokenPath, 'utf8');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error?.code)) {
      rememberT3Email(dirKey, '', cacheDir, allowWrite);
      return '';
    }
    return resolveTransientT3Email(dirKey, cacheDir);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return resolveTransientT3Email(dirKey, cacheDir);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    rememberT3Email(dirKey, '', cacheDir, allowWrite);
    return '';
  }
  const email = normalizeAccountEmail(parsed.id_token_email);
  if (!email) {
    rememberT3Email(dirKey, '', cacheDir, allowWrite);
    return '';
  }
  rememberT3Email(dirKey, email, cacheDir, allowWrite);
  return email;
}

function isT3DiscoveryEnabled(options = {}) {
  if (!(options?.includeT3 ?? (options?.includeCli !== false))) return false;
  if (options?.t3Home === false || options?.t3Home === null) return false;
  if (typeof options?.t3Home === 'string') return Boolean(options.t3Home.trim());
  const env = options?.env || process.env;
  if (typeof env?.T3CODE_HOME === 'string') return Boolean(env.T3CODE_HOME.trim());
  return true;
}

function expandLeadingTilde(rawPath) {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function discoverT3AntigravityDataDirs(resolvedPrimaryDir, options = {}) {
  if (!isT3DiscoveryEnabled(options)) return [];
  const env = options?.env || process.env;
  let t3Home = '';
  if (typeof options?.t3Home === 'string') {
    t3Home = options.t3Home.trim();
  } else if (typeof env?.T3CODE_HOME === 'string') {
    t3Home = env.T3CODE_HOME.trim();
  } else if (
    basename(resolvedPrimaryDir).toLowerCase() === DESKTOP_APP_DIR_NAME &&
    basename(dirname(resolvedPrimaryDir)).toLowerCase() === GEMINI_DIR_NAME
  ) {
    t3Home = join(dirname(dirname(resolvedPrimaryDir)), T3_DIR_NAME);
  }
  if (!t3Home) return [];
  const profilesDir = join(resolve(expandLeadingTilde(t3Home)), 'userdata', 'providers', 'antigravity');
  let entries = [];
  try {
    entries = readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(entry => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => join(profilesDir, entry.name, T3_ACP_DIR_NAME))
    .filter(acpDir => isStrictDirectory(acpDir) && isStrictDirectory(join(acpDir, 'conversations')))
    .map(acpDir => resolve(acpDir));
}

function resolveUsageDataDirEntries(appDataDir, options = {}) {
  const resolvedPrimaryDir = typeof appDataDir === 'string' && appDataDir.trim() ? resolve(appDataDir.trim()) : '';
  if (!resolvedPrimaryDir) return { primaryDir: '', dataDirs: [], readOnlyDirKeys: new Set() };
  const candidates = [{ dir: resolvedPrimaryDir, readOnly: false }];
  if (options?.includeCli !== false) {
    const env = options?.env || process.env;
    if (typeof options?.cliDataDir === 'string') {
      if (options.cliDataDir.trim()) candidates.push({ dir: resolve(options.cliDataDir.trim()), readOnly: false });
    } else if (typeof env?.ANTIGRAVITY_CLI_DATA_DIR === 'string') {
      if (env.ANTIGRAVITY_CLI_DATA_DIR.trim()) candidates.push({ dir: resolve(env.ANTIGRAVITY_CLI_DATA_DIR.trim()), readOnly: false });
    } else if (basename(resolvedPrimaryDir).toLowerCase() === DESKTOP_APP_DIR_NAME) {
      candidates.push({ dir: join(dirname(resolvedPrimaryDir), CLI_APP_DIR_NAME), readOnly: false });
    }
  }
  for (const t3Dir of discoverT3AntigravityDataDirs(resolvedPrimaryDir, options)) {
    candidates.push({ dir: t3Dir, readOnly: true });
  }
  if (Array.isArray(options?.extraDirs)) {
    for (const extraDir of options.extraDirs) {
      if (typeof extraDir === 'string' && extraDir.trim()) candidates.push({ dir: resolve(extraDir.trim()), readOnly: false });
    }
  }
  const seenKeys = new Set();
  const dataDirs = [];
  const readOnlyDirKeys = new Set();
  for (const { dir, readOnly } of candidates) {
    const normalizedDirKey = normalizeDirKey(dir);
    if (!seenKeys.has(normalizedDirKey)) {
      seenKeys.add(normalizedDirKey);
      dataDirs.push(dir);
    }
    if (readOnly) readOnlyDirKeys.add(normalizedDirKey);
  }
  return { primaryDir: resolvedPrimaryDir, dataDirs, readOnlyDirKeys };
}

export function resolveUsageDataDirs(appDataDir, options = {}) {
  return resolveUsageDataDirEntries(appDataDir, options).dataDirs;
}

const DB_FILE_NAME_RE = /^[\w-]+\.db$/;
const DB_CACHE_VERSION = 4;
const DB_CACHE_FLUSH_INTERVAL_MS = 300000;
const ARCHIVE_MEM_TTL_MS = 300000;

let cache;
const fileEventsCache = new Map();
let fileCacheKey = '';
const loadedDiskDirs = new Set();
const diskDirtyDirs = new Set();
const diskFlushAt = new Map();
const archiveMemCache = new Map();

function fileStamp(filePath) {
  try {
    const s = statSync(filePath);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

function usageCacheDir(dataDir, primaryDir, readOnlyDirKeys) {
  const dirKey = normalizeDirKey(dataDir);
  if (!readOnlyDirKeys.has(dirKey)) {
    return join(dataDir, 'plugin_data', 'agy-powertools');
  }
  const keyHash = createHash('sha256').update(dirKey).digest('hex').slice(0, 16);
  return join(primaryDir, 'plugin_data', 'agy-powertools', 'external', keyHash);
}

function loadDbEventsCache(dataDir, convDir, cacheDir = join(dataDir, 'plugin_data', 'agy-powertools')) {
  if (loadedDiskDirs.has(dataDir)) return;
  loadedDiskDirs.add(dataDir);
  const cachePath = join(cacheDir, 'db-events-cache.json');
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (parsed?.version !== DB_CACHE_VERSION || !parsed.files || typeof parsed.files !== 'object') return;
    for (const [name, entry] of Object.entries(parsed.files)) {
      if (!DB_FILE_NAME_RE.test(name)) continue;
      if (typeof entry?.stamp !== 'string' || !Array.isArray(entry?.events)) continue;
      let valid = true;
      const events = [];
      for (const r of entry.events) {
        if (!r || typeof r !== 'object' || typeof r.id !== 'string' || typeof r.conversationId !== 'string' || !Array.isArray(r.retryErrors)) {
          valid = false;
          break;
        }
        events.push(normalizeArchivedEvent(r));
      }
      if (!valid) continue;
      fileEventsCache.set(join(convDir, name), { stamp: entry.stamp.replace(/^(\d+(?:\.\d+)?:\d+\|)\d+(?:\.\d+)?:0$/, '$1'), events });
    }
  } catch { /* Missing or invalid disk cache falls back to cold scan. */ }
}

function saveDbEventsCache(dataDir, convDir, activeFileNames, cacheDir = join(dataDir, 'plugin_data', 'agy-powertools'), { allowWrite = true } = {}) {
  if (!allowWrite) return;
  const directory = cacheDir;
  const cachePath = join(directory, 'db-events-cache.json');
  const files = {};
  for (const name of activeFileNames) {
    const entry = fileEventsCache.get(join(convDir, name));
    if (entry) files[name] = entry;
  }
  const temp = join(directory, `db-events-cache-${randomUUID()}.tmp`);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify({ version: DB_CACHE_VERSION, files }), { flag: 'wx', mode: 0o600 });
    renameSync(temp, cachePath);
    diskDirtyDirs.delete(dataDir);
    diskFlushAt.set(dataDir, Date.now());
  } catch { /* Read-only profiles keep using in-memory cache. */ }
  finally { try { rmSync(temp, { force: true }); } catch {} }
}

const ARCHIVE_RETENTION_MS = 90 * 86400000;
const ARCHIVE_MAX_REQUESTS = 20000;

function normalizeArchivedEvent(record) {
  if (!record) return record;
  let normalized = record;
  let hasValidEmail = false;
  if ('accountEmail' in normalized) {
    const cleanEmail = normalizeAccountEmail(normalized.accountEmail);
    if (!cleanEmail) {
      const { accountEmail: _drop, ...rest } = normalized;
      normalized = rest;
    } else {
      hasValidEmail = true;
      if (normalized.accountEmail !== cleanEmail) {
        normalized = { ...normalized, accountEmail: cleanEmail };
      }
    }
  }
  if ('unattributedExternal' in normalized) {
    if (hasValidEmail || normalized.unattributedExternal !== true) {
      const { unattributedExternal: _dropU, ...rest } = normalized;
      normalized = rest;
    }
  }
  const isStreamTimed = normalized.tpsMode === 'stream' || (
    normalized.tpsMode == null &&
    normalized.tpsDurationMs != null &&
    normalized.streamingMs != null &&
    normalized.tpsDurationMs === normalized.streamingMs
  );
  if (!isStreamTimed) return normalized;
  const durationMs = normalized.durationMs != null
    ? normalized.durationMs
    : (normalized.ttftMs != null && normalized.streamingMs != null ? normalized.ttftMs + normalized.streamingMs : null);
  if (!isBufferedTailFlush(normalized.outputTokens, normalized.streamingMs, durationMs)) return normalized;
  const speed = resolveRequestSpeed({
    outputTokens: normalized.outputTokens,
    ttftMs: normalized.ttftMs,
    streamingMs: normalized.streamingMs,
    durationMs
  });
  return {
    ...normalized,
    durationMs: speed.durationMs,
    tpsDurationMs: speed.tpsDurationMs,
    tps: speed.tps,
    wholeTps: normalized.wholeTps ?? speed.wholeTps,
    tpsMode: speed.tpsMode
  };
}

function mergeUsageArchive(dataDir, parsedIds, liveEvents, now, cacheDir = join(dataDir, 'plugin_data', 'agy-powertools'), { allowWrite = true } = {}) {
  const directory = cacheDir;
  const path = join(directory, 'usage-history-cache.json');
  let previous = '', archived = [];
  try {
    previous = readFileSync(path, 'utf8');
    const records = JSON.parse(previous);
    if (Array.isArray(records)) archived = records.filter(r => r && typeof r.id === 'string' &&
      typeof r.conversationId === 'string' && Array.isArray(r.retryErrors)).map(normalizeArchivedEvent);
  } catch { /* A missing or invalid archive can be rebuilt from live files. */ }
  const cutoff = now - ARCHIVE_RETENTION_MS;
  const retained = archived.filter(r => r.timestampMs >= cutoff && !parsedIds.has(r.conversationId));
  const records = liveEvents.filter(r => r.timestampMs >= cutoff).concat(retained)
    .sort((a, b) => b.timestampMs - a.timestampMs).slice(0, ARCHIVE_MAX_REQUESTS);
  const serialized = JSON.stringify(records);
  if (allowWrite && (previous || records.length) && previous !== serialized) {
    const temp = join(directory, 'usage-history-' + randomUUID() + '.tmp');
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(temp, serialized, { flag: 'wx', mode: 0o600 });
      renameSync(temp, path);
    } catch { /* Live statistics remain available on read-only profiles. */ }
    finally { try { rmSync(temp, { force: true }); } catch {} }
  }
  return records.filter(r => !parsedIds.has(r.conversationId));
}

function readArchivedEventsFile(archivePath, cutoff) {
  try {
    if (!lstatSync(archivePath).isFile()) return [];
    const records = JSON.parse(readFileSync(archivePath, 'utf8'));
    if (!Array.isArray(records)) return [];
    return records
      .filter(r => r && typeof r.id === 'string' && typeof r.conversationId === 'string' && Array.isArray(r.retryErrors))
      .map(normalizeArchivedEvent)
      .filter(r => r.timestampMs >= cutoff);
  } catch {
    return [];
  }
}

function appendEvents(target, items) {
  for (const item of items) target.push(item);
}

function loadOrphanedExternalArchives(primaryDir, activeExternalCacheDirs, nowMs, force) {
  if (!primaryDir) return [];
  const externalRoot = join(primaryDir, 'plugin_data', 'agy-powertools', 'external');
  let entries = [];
  try {
    entries = readdirSync(externalRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const cutoff = nowMs - ARCHIVE_RETENTION_MS;
  const orphaned = [];
  for (const entry of entries.filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const extCacheDir = join(externalRoot, entry.name);
    if (activeExternalCacheDirs.has(normalizeDirKey(extCacheDir))) continue;
    const archivePath = join(extCacheDir, 'usage-history-cache.json');
    const archiveStamp = fileStamp(archivePath);
    if (!archiveStamp) continue;
    const memKey = `orphan:${extCacheDir}`;
    const memArchive = archiveMemCache.get(memKey);
    let events;
    if (!force && memArchive && memArchive.stamp === archiveStamp && nowMs - memArchive.at < ARCHIVE_MEM_TTL_MS) {
      events = memArchive.events.filter(r => r.timestampMs >= cutoff);
    } else {
      events = readArchivedEventsFile(archivePath, cutoff);
      archiveMemCache.set(memKey, { at: nowMs, stamp: archiveStamp, events });
    }
    appendEvents(orphaned, events);
  }
  return orphaned;
}

export function usageDashboard(appDataDir, options = {}) {
  const force = options?.force === true;
  const refreshActive = options?.refreshActive === true;
  const ttlMs = Number.isFinite(options?.maxAgeMs) && options.maxAgeMs >= 0 ? options.maxAgeMs : DASHBOARD_CACHE_TTL_MS;
  const includeT3 = isT3DiscoveryEnabled(options);
  const { primaryDir, dataDirs, readOnlyDirKeys } = resolveUsageDataDirEntries(appDataDir, options);
  const allowPrimaryDiskWrite = !readOnlyDirKeys.has(normalizeDirKey(primaryDir));
  const profileEmailsByDir = new Map();
  if (readOnlyDirKeys.size > 0) {
    for (const dataDir of dataDirs) {
      if (readOnlyDirKeys.has(normalizeDirKey(dataDir))) {
        const cacheDir = usageCacheDir(dataDir, primaryDir, readOnlyDirKeys);
        profileEmailsByDir.set(dataDir, readT3ProfileEmail(dataDir, cacheDir, { allowWrite: allowPrimaryDiskWrite }));
      }
    }
  }
  const t3EmailsSig = profileEmailsByDir.size > 0
    ? [...profileEmailsByDir.entries()].map(([dir, email]) => `${dir}=${email}`).join('\0')
    : '';
  const cacheKey = `${dataDirs.join('\0')}\x01${[...readOnlyDirKeys].join('\0')}\x01${includeT3 ? '1' : '0'}`;
  if (!force && !refreshActive && ttlMs > 0 && cache?.dir === cacheKey && cache?.t3EmailsSig === t3EmailsSig && Date.now() - cache.at < ttlMs) return cache.value;
  const activeCutoff = Date.now() - ACTIVE_DB_AGE_MS;
  if (fileCacheKey !== cacheKey) {
    fileEventsCache.clear();
    loadedDiskDirs.clear();
    diskDirtyDirs.clear();
    diskFlushAt.clear();
    archiveMemCache.clear();
    persistedT3Emails.clear();
    fileCacheKey = cacheKey;
  }
  const activeFiles = new Set();
  const activeExternalCacheDirs = new Set();
  const unique = new Map();
  const archivedEvents = [];
  const parsedConversations = new Set();
  for (const dataDir of dataDirs) {
    const parsedIds = new Set();
    const liveEvents = [];
    const convDir = join(dataDir, 'conversations');
    const isReadOnlyDir = readOnlyDirKeys.has(normalizeDirKey(dataDir));
    const profileEmail = isReadOnlyDir ? (profileEmailsByDir.get(dataDir) || '') : '';
    const cacheDir = usageCacheDir(dataDir, primaryDir, readOnlyDirKeys);
    if (isReadOnlyDir) {
      activeExternalCacheDirs.add(normalizeDirKey(cacheDir));
    }
    loadDbEventsCache(dataDir, convDir, cacheDir);
    let entries = [];
    try { entries = readdirSync(convDir); } catch {}
    const files = entries.filter(name => DB_FILE_NAME_RE.test(name));
    const cacheableFiles = [];
    let dirChanged = false, dirParsedCount = 0;
    const dirActiveFiles = new Set();
    for (const file of files) {
      const databasePath = join(convDir, file);
      activeFiles.add(databasePath);
      dirActiveFiles.add(databasePath);
      const id = file.slice(0, -3);
      const mainStamp = fileStamp(databasePath);
      const walStamp = walFileStamp(`${databasePath}-wal`);
      const stamp = walStamp === null ? null : `${mainStamp}|${walStamp}`;
      const refreshDb = refreshActive && (Boolean(walStamp) || Number.parseFloat(mainStamp) >= activeCutoff);
      const cached = fileEventsCache.get(databasePath);
      const cacheMiss = stamp === null || cached?.stamp !== stamp;
      let events = cached?.events;
      let effectiveStamp = stamp;
      if (force || cacheMiss || refreshDb) {
        const db = readDatabase(dataDir, id, { force: force || refreshDb || stamp === null, walStamp, noSidecarWrites: isReadOnlyDir });
        if (db) {
          events = requestEvents(db, id);
          effectiveStamp = 'snapshotStamp' in db ? db.snapshotStamp : stamp;
          if (effectiveStamp !== null) {
            fileEventsCache.set(databasePath, { stamp: effectiveStamp, events });
            dirChanged = true;
            dirParsedCount++;
          }
        } else if (force || cacheMiss) continue;
      }
      if (effectiveStamp !== null) cacheableFiles.push(file);
      parsedIds.add(id);
      parsedConversations.add(id);
      for (const event of events) {
        let attributed = event;
        if (isReadOnlyDir) {
          if (profileEmail) {
            if ('unattributedExternal' in event) {
              const { unattributedExternal: _dropU, ...raw } = event;
              attributed = { ...raw, accountEmail: profileEmail };
            } else {
              attributed = event.accountEmail === profileEmail ? event : { ...event, accountEmail: profileEmail };
            }
          } else if ('accountEmail' in event) {
            const { accountEmail: _drop, ...raw } = event;
            attributed = raw.unattributedExternal === true ? raw : { ...raw, unattributedExternal: true };
          } else {
            attributed = event.unattributedExternal === true ? event : { ...event, unattributedExternal: true };
          }
        }
        liveEvents.push(attributed);
        if (!unique.has(attributed.id)) unique.set(attributed.id, attributed);
      }
    }
    const dirPrefix = convDir.endsWith(sep) ? convDir : convDir + sep;
    for (const cachedPath of fileEventsCache.keys()) {
      if (cachedPath.startsWith(dirPrefix) && !dirActiveFiles.has(cachedPath)) {
        fileEventsCache.delete(cachedPath);
        dirChanged = true;
      }
    }
    if (dirChanged) diskDirtyDirs.add(dataDir);
    const nowMs = Date.now();
    const archivePath = join(cacheDir, 'usage-history-cache.json');
    const archiveStamp = fileStamp(archivePath);
    const memArchive = archiveMemCache.get(dataDir);
    let dirArchived;
    if (
      !force &&
      !dirChanged &&
      memArchive &&
      memArchive.stamp === archiveStamp &&
      memArchive.profileEmail === profileEmail &&
      nowMs - memArchive.at < ARCHIVE_MEM_TTL_MS
    ) {
      dirArchived = memArchive.events;
    } else {
      dirArchived = mergeUsageArchive(dataDir, parsedIds, liveEvents, nowMs, cacheDir, { allowWrite: allowPrimaryDiskWrite });
      archiveMemCache.set(dataDir, { at: nowMs, stamp: fileStamp(archivePath), profileEmail, events: dirArchived });
    }
    appendEvents(archivedEvents, dirArchived);
    const dbCachePath = join(cacheDir, 'db-events-cache.json');
    if (allowPrimaryDiskWrite && diskDirtyDirs.has(dataDir) && (files.length > 0 || existsSync(dbCachePath)) && ((dirChanged && force) || dirParsedCount >= 10 || files.length === 0 || nowMs - (diskFlushAt.get(dataDir) || 0) >= DB_CACHE_FLUSH_INTERVAL_MS)) {
      saveDbEventsCache(dataDir, convDir, cacheableFiles, cacheDir, { allowWrite: allowPrimaryDiskWrite });
    }
  }
  if (includeT3) {
    appendEvents(archivedEvents, loadOrphanedExternalArchives(primaryDir, activeExternalCacheDirs, Date.now(), force));
  }
  for (const event of archivedEvents) {
    if (!parsedConversations.has(event.conversationId) && !unique.has(event.id)) unique.set(event.id, event);
  }
  for (const cachedPath of fileEventsCache.keys()) {
    if (!activeFiles.has(cachedPath)) fileEventsCache.delete(cachedPath);
  }
  const requests = [...unique.values()].sort((a,b) => (b.timestampMs || 0) - (a.timestampMs || 0));
  const days = new Map();
  for (const r of requests) {
    if (!r.timestampMs) continue;
    const date = new Date(r.timestampMs);
    const key = `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
    if (!days.has(key)) days.set(key, { date: key, requests: 0, tokens: 0 });
    const day = days.get(key); day.requests++; day.tokens += r.inputTokens + r.cacheReadTokens + r.outputTokens;
  }
  const errors=requests.flatMap(r=>[...(r.error?[r]:[]),...requestRetryErrors(r).map((error,index)=>({...r,id:`${r.id}:retry:${index}`,status:'error',error}))]);
  const value = { requests, totalRequests: requests.length, errors, totalErrors:errors.length, days:[...days.values()], updatedAtMs:Date.now() };
  cache = { dir: cacheKey, t3EmailsSig, at: Date.now(), value }; return value;
}
