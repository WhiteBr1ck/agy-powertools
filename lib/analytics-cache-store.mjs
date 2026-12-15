import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

let DatabaseSync;
try {
  ({ DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
    || (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')
      ? createRequire(import.meta.url)('node:sqlite')
      : (typeof require === 'function' ? require('node:sqlite') : {})));
} catch { /* Fallback to legacy JSON cache if node:sqlite is unavailable. */ }

export const hasAnalyticsSqlite = typeof DatabaseSync === 'function';
export const DB_EVENTS_SQLITE_NAME = 'db-events-cache.sqlite';
export const DB_EVENTS_JSON_NAME = 'db-events-cache.json';
export const USAGE_ARCHIVE_SQLITE_NAME = 'usage-history-cache.sqlite';
export const USAGE_ARCHIVE_JSON_NAME = 'usage-history-cache.json';

const ARCHIVE_SQLITE_SCHEMA_VERSION = '1';
// DatabaseSync waits on the sidecar's main thread. A busy cache can wait for the next poll.
const BUSY_TIMEOUT = 'PRAGMA busy_timeout = 100;';
const SQLITE_PRAGMAS = BUSY_TIMEOUT + ' PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;';
export const SQLITE_ASYNC_CHUNK_ROWS = 5000;

export function getDbEventsSqlitePath(cacheDir) {
  return join(cacheDir, DB_EVENTS_SQLITE_NAME);
}

export function getDbEventsJsonPath(cacheDir) {
  return join(cacheDir, DB_EVENTS_JSON_NAME);
}

export function getUsageArchiveSqlitePath(cacheDir) {
  return join(cacheDir, USAGE_ARCHIVE_SQLITE_NAME);
}

export function getUsageArchiveJsonPath(cacheDir) {
  return join(cacheDir, USAGE_ARCHIVE_JSON_NAME);
}

export function sameCachedEvent(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const retryCount = a.retryErrors?.length || 0;
  if (
    a.id !== b.id ||
    a.conversationId !== b.conversationId ||
    a.stepIndex !== b.stepIndex ||
    a.projectName !== b.projectName ||
    a.projectPath !== b.projectPath ||
    a.source !== b.source ||
    a.timestampMs !== b.timestampMs ||
    a.model !== b.model ||
    a.responseModel !== b.responseModel ||
    a.responseModelFull !== b.responseModelFull ||
    a.apiProvider !== b.apiProvider ||
    a.serviceTier !== b.serviceTier ||
    a.modelEnum !== b.modelEnum ||
    a.role !== b.role ||
    a.kind !== b.kind ||
    a.inputTokens !== b.inputTokens ||
    a.cacheReadTokens !== b.cacheReadTokens ||
    a.outputTokens !== b.outputTokens ||
    a.thinkingTokens !== b.thinkingTokens ||
    a.responseTokens !== b.responseTokens ||
    a.cacheHitPercent !== b.cacheHitPercent ||
    a.ttftMs !== b.ttftMs ||
    a.streamingMs !== b.streamingMs ||
    a.durationMs !== b.durationMs ||
    a.tpsDurationMs !== b.tpsDurationMs ||
    a.tps !== b.tps ||
    a.wholeTps !== b.wholeTps ||
    a.tpsMode !== b.tpsMode ||
    a.status !== b.status ||
    a.error !== b.error ||
    a.retries !== b.retries ||
    a.accountEmail !== b.accountEmail ||
    a.externalEmailOverridden !== b.externalEmailOverridden ||
    a.unattributedExternal !== b.unattributedExternal ||
    a.acpLabel !== b.acpLabel ||
    a.deviceId !== b.deviceId ||
    retryCount !== (b.retryErrors?.length || 0)
  ) {
    return false;
  }
  for (let j = 0; j < retryCount; j++) {
    if (a.retryErrors[j] !== b.retryErrors[j]) return false;
  }
  return true;
}

export function removeLegacyJsonQuietly(jsonPath) {
  if (!jsonPath || !existsSync(jsonPath)) return;
  try { rmSync(jsonPath, { force: true }); } catch {}
}

function ensureDbEventsSchema(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS cached_files (file_name TEXT PRIMARY KEY, stamp TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS cached_events (' +
      'file_name TEXT NOT NULL,' +
      'seq INTEGER NOT NULL,' +
      'event_id TEXT NOT NULL,' +
      'payload TEXT NOT NULL,' +
      'PRIMARY KEY (file_name, seq)' +
    ');'
  );
}

function ensureUsageArchiveSchema(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS archive_events (' +
      'conversation_id TEXT NOT NULL,' +
      'id TEXT NOT NULL,' +
      'timestamp_ms INTEGER NOT NULL,' +
      'source TEXT NOT NULL,' +
      'payload TEXT NOT NULL,' +
      'PRIMARY KEY (conversation_id, id)' +
    ');' +
    'CREATE INDEX IF NOT EXISTS idx_archive_events_ts ON archive_events(timestamp_ms DESC);'
  );
}

// Each diff is valid only for the snapshot it was computed against. Other sidecars
// and the SSH worker can commit to the same path between a read and a flush.
const revisions = new WeakMap();
const activeWrites = new Map();

function revision(db) {
  return db.prepare("SELECT value FROM meta WHERE key = 'revision'").get()?.value;
}

function isCorrupt(err) {
  const code = err?.errcode & 255;
  return code === 11 || code === 26 || /database disk image is malformed|file is not a database/i.test(err?.message);
}

function readSnapshot(path, version, read) {
  if (!hasAnalyticsSqlite) return { status: 'missing' };
  let db;
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return { status: 'missing' };
    if (!stat.isFile() || stat.nlink !== 1) return { status: 'unavailable' };
    // A hot rollback journal left by a killed writer requires SQLite's own recovery.
    const readOnly = !existsSync(path + '-journal');
    db = new DatabaseSync(path, { readOnly });
    db.exec(BUSY_TIMEOUT + ' BEGIN;');
    if (db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value !== String(version)) {
      return { status: 'stale' };
    }
    const snapshot = read(db);
    revisions.set(snapshot.committedMap, revision(db));
    return { status: 'ok', ...snapshot };
  } catch (err) {
    // Busy, read-only, permissions and I/O errors are not evidence of corruption.
    if (isCorrupt(err) || err instanceof SyntaxError || /no such (table|column)/i.test(err.message)) {
      return { status: 'stale' };
    }
    return { status: 'unavailable' };
  } finally {
    if (db) { try { db.close(); } catch {} }
  }
}

export function readDbEventsSqlite(path, version) {
  return readSnapshot(path, version, db => {
    const files = new Map();
    for (const row of db.prepare('SELECT file_name, stamp FROM cached_files').iterate()) {
      files.set(row.file_name, { stamp: row.stamp, events: [] });
    }
    for (const row of db.prepare('SELECT file_name, seq, payload FROM cached_events ORDER BY file_name, seq').iterate()) {
      const target = files.get(row.file_name);
      if (!target || row.seq !== target.events.length) throw new SyntaxError('Incomplete event cache');
      target.events.push(JSON.parse(row.payload));
    }
    return { files, committedMap: files };
  });
}

export function archiveRecordKey(record) {
  return `${record.conversationId}\0${record.id}`;
}

export function readUsageArchiveSqlite(path) {
  return readSnapshot(path, ARCHIVE_SQLITE_SCHEMA_VERSION, db => {
    const records = [];
    const committedMap = new Map();
    for (const row of db.prepare('SELECT conversation_id, id, payload FROM archive_events ORDER BY timestamp_ms DESC').iterate()) {
      let record;
      try { record = JSON.parse(row.payload); } catch { /* Remove just this row on the next diff. */ }
      if (record?.id !== row.id || record?.conversationId !== row.conversation_id || !Array.isArray(record.retryErrors)) {
        const invalid = { id: row.id, conversationId: row.conversation_id };
        committedMap.set(archiveRecordKey(invalid), invalid);
        continue;
      }
      records.push(record);
      committedMap.set(archiveRecordKey(record), record);
    }
    return { records, committedMap };
  });
}

function dbEventsDiff(entries, prev) {
  const committedMap = new Map();
  const upserts = [];
  const deletes = [];
  for (const [name, { stamp, events }] of entries) {
    const old = prev?.get(name);
    const changed = [];
    for (let seq = 0; seq < events.length; seq++) {
      if (!sameCachedEvent(old?.events[seq], events[seq])) changed.push(seq);
    }
    const truncate = old && old.events.length > events.length;
    if (changed.length || truncate || old?.stamp !== stamp) {
      upserts.push({ name, stamp, events, changed, truncate, stampChanged: old?.stamp !== stamp });
    }
    committedMap.set(name, { stamp, events: events.slice() });
  }
  if (prev) for (const name of prev.keys()) if (!committedMap.has(name)) deletes.push(name);
  return { committedMap, upserts, deletes, full: !prev };
}

function* applyDbEvents(db, diff) {
  const file = db.prepare('INSERT INTO cached_files(file_name, stamp) VALUES (?, ?) ON CONFLICT(file_name) DO UPDATE SET stamp = excluded.stamp');
  const event = db.prepare(
    'INSERT INTO cached_events(file_name, seq, event_id, payload) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(file_name, seq) DO UPDATE SET event_id = excluded.event_id, payload = excluded.payload'
  );
  const remove = db.prepare('DELETE FROM cached_files WHERE file_name = ?');
  const truncate = db.prepare('DELETE FROM cached_events WHERE file_name = ? AND seq >= ?');
  for (const name of diff.deletes) {
    truncate.run(name, 0);
    remove.run(name);
  }
  let count = 0;
  for (const item of diff.upserts) {
    if (item.stampChanged) file.run(item.name, item.stamp);
    for (const seq of item.changed) {
      const record = item.events[seq];
      event.run(item.name, seq, record.id, JSON.stringify(record));
      if (++count % SQLITE_ASYNC_CHUNK_ROWS === 0) yield;
    }
    if (item.truncate) truncate.run(item.name, item.events.length);
  }
}

function archiveDiff(records, prev) {
  const committedMap = new Map();
  const upserts = [];
  const deletes = [];
  for (const record of records) {
    const key = archiveRecordKey(record);
    if (committedMap.has(key)) continue;
    committedMap.set(key, record);
    if (!sameCachedEvent(prev?.get(key), record)) upserts.push(record);
  }
  if (prev) for (const [key, record] of prev) if (!committedMap.has(key)) deletes.push(record);
  return { committedMap, upserts, deletes, full: !prev };
}

function* applyArchive(db, diff) {
  const upsert = db.prepare(
    'INSERT INTO archive_events(conversation_id, id, timestamp_ms, source, payload) VALUES (?, ?, ?, ?, ?) ' +
    'ON CONFLICT(conversation_id, id) DO UPDATE SET timestamp_ms = excluded.timestamp_ms, source = excluded.source, payload = excluded.payload'
  );
  const del = db.prepare('DELETE FROM archive_events WHERE conversation_id = ? AND id = ?');
  let count = 0;
  for (const r of diff.deletes) {
    del.run(r.conversationId, r.id);
    if (++count % SQLITE_ASYNC_CHUNK_ROWS === 0) yield;
  }
  for (const r of diff.upserts) {
    upsert.run(r.conversationId, r.id, r.timestampMs, r.source || 'app', JSON.stringify(r));
    if (++count % SQLITE_ASYNC_CHUNK_ROWS === 0) yield;
  }
}

const dbEventsStore = {
  ensureSchema: ensureDbEventsSchema, diff: dbEventsDiff, apply: applyDbEvents,
  reset: 'DROP TABLE IF EXISTS cached_events; DROP TABLE IF EXISTS cached_files;'
};
const archiveStore = {
  ensureSchema: ensureUsageArchiveSchema, diff: archiveDiff, apply: applyArchive,
  reset: 'DROP TABLE IF EXISTS archive_events;'
};

function removeIfStillEmpty(path, original) {
  if (!original?.isFile() || original.size !== 0n) return;
  try {
    const current = lstatSync(path, { bigint: true });
    if (current.dev === original.dev && current.ino === original.ino && current.size === 0n) {
      rmSync(path, { force: true });
    }
  } catch { /* Best effort. Startup also handles empty files. */ }
}

// Both synchronous and cooperative writers publish a single transaction. Yielding
// never commits a partial snapshot. Closing the iterator rolls back immediately.
function* transaction(path, store, version, diff, prev, createOnly) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid analytics cache path');
  let created;
  if (createOnly || !stat) {
    const fd = openSync(path, 'wx', 0o600);
    try { created = fstatSync(fd, { bigint: true }); } finally { closeSync(fd); }
  }
  let db;
  let open = false;
  let committed = false;
  try {
    db = new DatabaseSync(path);
    db.exec(SQLITE_PRAGMAS + ' BEGIN IMMEDIATE;');
    open = true;
    if (diff.full) db.exec(store.reset + ' DROP TABLE IF EXISTS meta;');
    store.ensureSchema(db);
    if (!diff.full && revisions.has(prev) && revision(db) !== revisions.get(prev)) {
      throw new Error('Analytics cache changed during refresh');
    }
    yield* store.apply(db, diff);
    const nextRevision = randomUUID();
    const setMeta = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    if (diff.full) setMeta.run('version', String(version));
    setMeta.run('revision', nextRevision);
    db.exec('COMMIT');
    open = false;
    committed = true;
    revisions.set(diff.committedMap, nextRevision);
  } finally {
    if (open) { try { db.exec('ROLLBACK'); } catch {} }
    if (db) { try { db.close(); } catch {} }
    if (!committed) removeIfStillEmpty(path, created);
  }
}

function* writeSnapshot(path, store, version, rows, prev, { fullReplace = false, createOnly = false } = {}) {
  if (!hasAnalyticsSqlite) return { wrote: false, committedMap: prev };
  let diff = store.diff(rows, fullReplace || !existsSync(path) ? null : prev);
  if (!diff.full && !diff.upserts.length && !diff.deletes.length) {
    return { wrote: false, committedMap: prev };
  }
  try {
    yield* transaction(path, store, version, diff, prev, createOnly);
  } catch (err) {
    if (!isCorrupt(err)) throw err;
    // Replace a proven corrupt file only after a complete rebuild succeeds.
    const temp = path + '.' + randomUUID() + '.tmp';
    const journal = path + '-journal';
    const oldJournal = lstatSync(journal, { bigint: true, throwIfNoEntry: false });
    try {
      diff = store.diff(rows, null);
      yield* transaction(temp, store, version, diff, null, true);
      renameSync(temp, path);
      removeIfStillEmpty(journal, oldJournal);
    } finally {
      try { rmSync(temp, { force: true }); } catch {}
    }
  }
  return { wrote: true, committedMap: diff.committedMap };
}

export function cancelAllAnalyticsSqliteWrites() {
  for (const path of activeWrites.keys()) cancelAnalyticsSqliteWrite(path);
}

export function cancelAnalyticsSqliteWrite(path) {
  const pending = activeWrites.get(path);
  if (!pending) return;
  activeWrites.delete(path);
  pending.return();
}

function writeSync(path, ...args) {
  cancelAnalyticsSqliteWrite(path);
  const writer = writeSnapshot(path, ...args);
  let step = writer.next();
  while (!step.done) step = writer.next();
  return step.value;
}

async function writeAsync(path, store, version, rows, prev, options = {}) {
  cancelAnalyticsSqliteWrite(path);
  // Reserve a new file exclusively even if another process wins the first turn.
  const writer = writeSnapshot(path, store, version, rows, prev, { ...options, createOnly: !existsSync(path) });
  activeWrites.set(path, writer);
  try {
    while (true) {
      await new Promise(resolve => setImmediate(resolve));
      if (activeWrites.get(path) !== writer || options.shouldAbort?.()) {
        return { wrote: false, aborted: true, committedMap: prev };
      }
      const step = writer.next();
      if (step.done) return { ...step.value, aborted: false };
    }
  } finally {
    if (activeWrites.get(path) === writer) activeWrites.delete(path);
    writer.return();
  }
}

export function writeDbEventsSqliteSync(path, version, entries, prev, options) {
  return writeSync(path, dbEventsStore, version, entries, prev, options);
}

export function writeDbEventsSqliteAsync(path, version, entries, prev, options) {
  return writeAsync(path, dbEventsStore, version, entries, prev, options);
}

export function writeUsageArchiveSqliteSync(path, records, prev, options) {
  return writeSync(path, archiveStore, ARCHIVE_SQLITE_SCHEMA_VERSION, records, prev, options);
}

export function writeUsageArchiveSqliteAsync(path, records, prev, options) {
  return writeAsync(path, archiveStore, ARCHIVE_SQLITE_SCHEMA_VERSION, records, prev, options);
}
