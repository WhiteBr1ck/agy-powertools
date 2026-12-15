import type {
  DashboardSnapshot,
  DayStat,
  ModelStat,
  ProviderStat,
  RangeKey,
  RequestRow,
  SnapshotFilters,
  TokenTotals,
  WorkspaceStat
} from '../protocol'
import { estimateCostUsd } from './pricing'

/** One turn as read from Orca's session database, before filtering. */
export type RawTurn = {
  id: string
  sessionId: string
  turnId: string | null
  provider: string | null
  model: string | null
  workspaceId: string | null
  startedAt: number | null
  completedAt: number | null
  inputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  outputTokens: number
  state: string | null
  outcome: string | null
}

/** Everything one read of the database produced, cached by the data layer. */
export type Dataset = {
  available: boolean
  reason?: string
  dbPath: string
  generatedAt: number
  sessions: number
  items: number
  workspaceCount: number
  turns: RawTurn[]
}

const UNKNOWN = 'unknown'

export function workspaceName(workspaceId: string | null): string | null {
  if (!workspaceId) return null
  const path = workspaceId.includes('::')
    ? workspaceId.slice(workspaceId.indexOf('::') + 2)
    : workspaceId
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? workspaceId
}

function rangeBounds(key: RangeKey, now: number): { from: number | null; to: number | null } {
  const dayStart = new Date(now)
  dayStart.setHours(0, 0, 0, 0)
  switch (key) {
    case 'today':
      return { from: dayStart.getTime(), to: null }
    case '24h':
      return { from: now - 24 * 60 * 60_000, to: null }
    case '7d':
      return { from: now - 7 * 24 * 60 * 60_000, to: null }
    case '30d':
      return { from: now - 30 * 24 * 60 * 60_000, to: null }
    default:
      return { from: null, to: null }
  }
}

function dayKey(timestamp: number | null): string | null {
  if (timestamp === null) return null
  const date = new Date(timestamp)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

type Bucket = { requests: number; tokens: number; cost: number; costKnown: number }

function emptyBucket(): Bucket {
  return { requests: 0, tokens: 0, cost: 0, costKnown: 0 }
}

function bucketFor(map: Map<string, Bucket>, key: string): Bucket {
  let bucket = map.get(key)
  if (!bucket) {
    bucket = emptyBucket()
    map.set(key, bucket)
  }
  return bucket
}

function addToBucket(bucket: Bucket, tokens: number, cost: number | null): void {
  bucket.requests += 1
  bucket.tokens += tokens
  if (cost !== null) {
    bucket.cost += cost
    bucket.costKnown += 1
  }
}

function bucketCost(bucket: Bucket): number | null {
  return bucket.costKnown > 0 ? bucket.cost : null
}

function emptyTotals(): TokenTotals {
  return {
    requests: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: null,
    knownCostRequests: 0,
    cacheHitRate: null,
    avgTps: null
  }
}

export function emptySnapshot(dbPath: string, reason: string): DashboardSnapshot {
  return {
    available: false,
    reason,
    dbPath,
    generatedAt: Date.now(),
    sessions: 0,
    items: 0,
    turns: 0,
    workspaceCount: 0,
    range: { key: 'all', from: null, to: null },
    totals: emptyTotals(),
    byProvider: [],
    byModel: [],
    byWorkspace: [],
    byDay: [],
    requests: [],
    options: { providers: [], models: [], workspaces: [] }
  }
}

function toRow(turn: RawTurn): RequestRow {
  const totalTokens =
    turn.inputTokens + turn.cacheReadTokens + turn.cacheCreationTokens + turn.outputTokens
  const durationMs =
    turn.startedAt !== null && turn.completedAt !== null && turn.completedAt >= turn.startedAt
      ? turn.completedAt - turn.startedAt
      : null
  const tps = durationMs !== null && durationMs > 0 ? turn.outputTokens / (durationMs / 1000) : null
  const cacheBase = turn.inputTokens + turn.cacheReadTokens
  const cacheHitRate = cacheBase > 0 ? turn.cacheReadTokens / cacheBase : null

  return {
    id: turn.id,
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    provider: turn.provider,
    model: turn.model,
    workspaceId: turn.workspaceId,
    workspaceName: workspaceName(turn.workspaceId),
    startedAt: turn.startedAt,
    completedAt: turn.completedAt,
    durationMs,
    tps,
    inputTokens: turn.inputTokens,
    cacheReadTokens: turn.cacheReadTokens,
    cacheCreationTokens: turn.cacheCreationTokens,
    outputTokens: turn.outputTokens,
    totalTokens,
    cacheHitRate,
    costUsd: estimateCostUsd({
      model: turn.model,
      inputTokens: turn.inputTokens,
      cacheReadTokens: turn.cacheReadTokens,
      cacheCreationTokens: turn.cacheCreationTokens,
      outputTokens: turn.outputTokens
    }),
    state: turn.state,
    outcome: turn.outcome
  }
}

function matchesFilters(
  turn: RawTurn,
  options: {
    from: number | null
    to: number | null
    provider: string | null
    model: string | null
    workspace: string | null
    search: string
  }
): boolean {
  const timestamp = turn.startedAt ?? turn.completedAt ?? 0
  if (options.from !== null && timestamp < options.from) return false
  if (options.to !== null && timestamp > options.to) return false
  if (options.provider !== null && (turn.provider ?? UNKNOWN) !== options.provider) return false
  if (options.model !== null && (turn.model ?? UNKNOWN) !== options.model) return false
  if (options.workspace !== null && (turn.workspaceId ?? UNKNOWN) !== options.workspace) return false

  if (options.search) {
    const haystack = [
      turn.provider,
      turn.model,
      turn.workspaceId,
      turn.sessionId,
      turn.turnId,
      turn.state,
      turn.outcome
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    if (!haystack.includes(options.search)) return false
  }
  return true
}

/**
 * Pure aggregation over one dataset. Filtering, totals, distributions and the
 * request table all come from here, so the panel and the tests share one
 * definition of each metric.
 */
export function buildSnapshot(
  dataset: Dataset,
  filters: SnapshotFilters = {}
): DashboardSnapshot {
  if (!dataset.available) return emptySnapshot(dataset.dbPath, dataset.reason ?? 'unavailable')

  const rangeKey: RangeKey = filters.range ?? 'all'
  const { from, to } = rangeBounds(rangeKey, Date.now())
  const provider = filters.provider && filters.provider !== 'all' ? filters.provider : null
  const model = filters.model && filters.model !== 'all' ? filters.model : null
  const workspace = filters.workspace && filters.workspace !== 'all' ? filters.workspace : null
  const search = filters.search?.trim().toLowerCase() ?? ''

  const filtered = dataset.turns.filter((turn) =>
    matchesFilters(turn, { from, to, provider, model, workspace, search })
  )

  const rows = filtered
    .map(toRow)
    .sort(
      (a, b) => (b.completedAt ?? b.startedAt ?? 0) - (a.completedAt ?? a.startedAt ?? 0)
    )

  const totals = emptyTotals()
  let totalDurationMs = 0
  let costSum = 0
  let costKnown = 0
  for (const row of rows) {
    totals.requests += 1
    totals.inputTokens += row.inputTokens
    totals.cacheReadTokens += row.cacheReadTokens
    totals.cacheCreationTokens += row.cacheCreationTokens
    totals.outputTokens += row.outputTokens
    totals.totalTokens += row.totalTokens
    if (row.durationMs !== null) totalDurationMs += row.durationMs
    if (row.costUsd !== null) {
      costSum += row.costUsd
      costKnown += 1
    }
  }
  totals.costUsd = costKnown > 0 ? costSum : null
  totals.knownCostRequests = costKnown
  const cacheBase = totals.inputTokens + totals.cacheReadTokens
  totals.cacheHitRate = cacheBase > 0 ? totals.cacheReadTokens / cacheBase : null
  totals.avgTps = totalDurationMs > 0 ? totals.outputTokens / (totalDurationMs / 1000) : null

  const providerBuckets = new Map<string, Bucket>()
  const modelBuckets = new Map<string, Bucket>()
  const workspaceBuckets = new Map<string, Bucket>()
  const dayBuckets = new Map<string, Bucket>()

  for (const row of rows) {
    addToBucket(bucketFor(providerBuckets, row.provider ?? UNKNOWN), row.totalTokens, row.costUsd)
    addToBucket(bucketFor(modelBuckets, row.model ?? UNKNOWN), row.totalTokens, row.costUsd)
    addToBucket(
      bucketFor(workspaceBuckets, row.workspaceId ?? UNKNOWN),
      row.totalTokens,
      row.costUsd
    )
    const day = dayKey(row.completedAt ?? row.startedAt)
    if (day) addToBucket(bucketFor(dayBuckets, day), row.totalTokens, row.costUsd)
  }

  const byProvider: ProviderStat[] = [...providerBuckets.entries()]
    .map(([name, bucket]) => ({
      provider: name,
      requests: bucket.requests,
      tokens: bucket.tokens,
      costUsd: bucketCost(bucket)
    }))
    .sort((a, b) => b.tokens - a.tokens)

  const byModel: ModelStat[] = [...modelBuckets.entries()]
    .map(([name, bucket]) => ({
      model: name,
      requests: bucket.requests,
      tokens: bucket.tokens,
      costUsd: bucketCost(bucket)
    }))
    .sort((a, b) => b.tokens - a.tokens)

  const byWorkspace: WorkspaceStat[] = [...workspaceBuckets.entries()]
    .map(([id, bucket]) => ({
      workspaceId: id,
      workspaceName: workspaceName(id) ?? UNKNOWN,
      requests: bucket.requests,
      tokens: bucket.tokens,
      costUsd: bucketCost(bucket)
    }))
    .sort((a, b) => b.tokens - a.tokens)

  const byDay: DayStat[] = [...dayBuckets.entries()]
    .map(([day, bucket]) => ({
      day,
      requests: bucket.requests,
      tokens: bucket.tokens,
      costUsd: bucketCost(bucket)
    }))
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-60)

  const workspaceMap = new Map<string, string>()
  for (const turn of dataset.turns) {
    const id = turn.workspaceId ?? UNKNOWN
    if (!workspaceMap.has(id)) workspaceMap.set(id, workspaceName(turn.workspaceId) ?? UNKNOWN)
  }

  const options = {
    providers: [...new Set(dataset.turns.map((turn) => turn.provider ?? UNKNOWN))].sort(),
    models: [...new Set(dataset.turns.map((turn) => turn.model ?? UNKNOWN))].sort(),
    workspaces: [...workspaceMap.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  const limit = Math.min(500, Math.max(1, filters.limit ?? 200))

  return {
    available: true,
    dbPath: dataset.dbPath,
    generatedAt: Date.now(),
    sessions: dataset.sessions,
    items: dataset.items,
    turns: dataset.turns.length,
    workspaceCount: dataset.workspaceCount,
    range: { key: rangeKey, from, to },
    totals,
    byProvider,
    byModel,
    byWorkspace,
    byDay,
    requests: rows.slice(0, limit),
    options
  }
}
