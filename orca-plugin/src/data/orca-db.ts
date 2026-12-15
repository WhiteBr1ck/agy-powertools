import { existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DashboardSnapshot, SnapshotFilters } from '../protocol'
import { buildSnapshot, type Dataset, type RawTurn } from '../metrics/aggregate'
import { readAntigravityTurns } from './antigravity-db'

const require = createRequire(import.meta.url)

type SqliteStatement = {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
}
type SqliteDatabase = {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
}
type DatabaseSyncCtor = new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase

const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: DatabaseSyncCtor }

type SessionRecord = {
  provider?: unknown
  options?: { model?: unknown } | null
  location?: { workspaceId?: unknown } | null
  providerHandleChain?: { handle?: { resumeCursor?: unknown } | null }[] | null
}

type SessionInfo = {
  provider: string | null
  model: string | null
  workspaceId: string | null
}

type TurnBody = {
  turnId?: unknown
  state?: unknown
  outcome?: unknown
  startedAt?: unknown
  completedAt?: unknown
  contextUsage?: {
    used?: { usage?: Record<string, unknown> } | null
    window?: { tokens?: unknown } | null
  } | null
}

type TurnItem = {
  body?: TurnBody | null
}

const CACHE_TTL_MS = 10_000
const cache = new Map<string, { stamp: string; dataset: Dataset; at: number }>()

const compactFormatter = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1
})

export function formatCompact(value: number): string {
  return compactFormatter.format(Number.isFinite(value) ? value : 0)
}

export function resolveOrcaDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ORCA_USER_DATA_PATH) return env.ORCA_USER_DATA_PATH
  switch (process.platform) {
    case 'win32':
      return join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'orca')
    case 'darwin':
      return join(homedir(), 'Library', 'Application Support', 'orca')
    default:
      return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'orca')
  }
}

export function resolveOrcaSessionDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveOrcaDataDir(env), 'agent-session-domain.db')
}

function fileStamp(path: string): string {
  try {
    const stat = statSync(path)
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return 'missing'
  }
}

function databaseStamp(path: string): string {
  return `${fileStamp(path)}|${fileStamp(`${path}-wal`)}`
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function asTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function asTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/**
 * Orca stores the model for ACP agents (Antigravity) in the latest
 * `providerHandleChain[].handle.resumeCursor` JSON, not in `options.model`.
 */
function resolveModel(record: SessionRecord): string | null {
  const direct = asString(record.options?.model)
  if (direct) return direct

  const chain = Array.isArray(record.providerHandleChain) ? record.providerHandleChain : []
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const cursor = chain[index]?.handle?.resumeCursor
    if (typeof cursor !== 'string') continue
    try {
      const parsed = JSON.parse(cursor) as { model?: unknown }
      const model = asString(parsed.model)
      if (model) return model
    } catch {
      // Ignore a malformed cursor and keep looking at older handles.
    }
  }
  return null
}

function unavailableDataset(dbPath: string, reason: string): Dataset {
  return {
    available: false,
    reason,
    dbPath,
    generatedAt: Date.now(),
    sessions: 0,
    items: 0,
    workspaceCount: 0,
    turns: []
  }
}

/**
 * Read Orca's own agent session database in read-only mode. Results are
 * cached for a few seconds, keyed by the database and WAL file stamps, so a
 * panel refresh and the status bar timer do not rescan a large database.
 * The database belongs to Orca: this module never writes to it.
 */
export function readDataset(dbPath: string = resolveOrcaSessionDbPath()): Dataset {
  if (!existsSync(dbPath)) return unavailableDataset(dbPath, 'database-not-found')

  const stamp = databaseStamp(dbPath)
  const cached = cache.get(dbPath)
  if (cached && cached.stamp === stamp && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.dataset
  }

  let db: SqliteDatabase | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 2000;')

    const sessionRows = db
      .prepare('SELECT session_id, record_json FROM agent_session_records')
      .all() as { session_id: string; record_json: string }[]

    const itemCount = (db.prepare('SELECT COUNT(*) AS n FROM journal_items').get() as { n: number }).n

    const turnRows = db
      .prepare(
        `SELECT session_id, item_id, payload_json
         FROM journal_items
         WHERE kind = 'turn' AND payload_json LIKE '%contextUsage%'
         ORDER BY sequence DESC
         LIMIT 5000`
      )
      .all() as { session_id: string; item_id: string; payload_json: string }[]

    const sessions = new Map<string, SessionInfo>()
    for (const row of sessionRows) {
      let record: SessionRecord = {}
      try {
        record = JSON.parse(row.record_json) as SessionRecord
      } catch {
        // A malformed record should not hide the rest of the database.
      }
      const workspaceId = asString(record.location?.workspaceId)
      sessions.set(row.session_id, {
        provider: asString(record.provider),
        model: resolveModel(record),
        workspaceId
      })
    }

    const turns: RawTurn[] = []
    for (const row of turnRows) {
      let item: TurnItem
      try {
        item = JSON.parse(row.payload_json) as TurnItem
      } catch {
        continue
      }

      // `payload_json` is the whole journal item; the turn fields live under `body`.
      const body = item.body
      if (!body) continue

      const usage = body.contextUsage?.used?.usage
      if (!usage || typeof usage !== 'object') continue

      const info = sessions.get(row.session_id)
      turns.push({
        id: row.item_id,
        sessionId: row.session_id,
        turnId: asString(body.turnId),
        provider: info?.provider ?? null,
        model: info?.model ?? null,
        workspaceId: info?.workspaceId ?? null,
        startedAt: asTimestamp(body.startedAt),
        completedAt: asTimestamp(body.completedAt),
        inputTokens: asTokenCount(usage.inputTokens),
        cacheReadTokens: asTokenCount(usage.cacheReadInputTokens),
        cacheCreationTokens: asTokenCount(usage.cacheCreationInputTokens),
        outputTokens: asTokenCount(usage.outputTokens),
        state: asString(body.state),
        outcome: asString(body.outcome)
      })
    }

    const antigravityTurns = readAntigravityTurns(resolveOrcaDataDir())
    const mergedTurns =
      antigravityTurns.length > 0
        ? [...turns.filter((turn) => turn.provider !== 'antigravity'), ...antigravityTurns]
        : turns

    const sessionIds = new Set(mergedTurns.map((turn) => turn.sessionId))
    const workspaceIds = new Set(
      mergedTurns.map((turn) => turn.workspaceId).filter((id): id is string => Boolean(id))
    )

    const dataset: Dataset = {
      available: true,
      dbPath,
      generatedAt: Date.now(),
      sessions: sessionIds.size,
      items: itemCount,
      workspaceCount: workspaceIds.size,
      turns: mergedTurns
    }
    cache.set(dbPath, { stamp, dataset, at: Date.now() })
    return dataset
  } catch (error) {
    return unavailableDataset(dbPath, error instanceof Error ? error.message : String(error))
  } finally {
    try {
      db?.close()
    } catch {
      // Closing a read-only connection is best effort.
    }
  }
}

export function readSnapshot(
  filters: SnapshotFilters = {},
  dbPath: string = resolveOrcaSessionDbPath()
): DashboardSnapshot {
  return buildSnapshot(readDataset(dbPath), filters)
}
