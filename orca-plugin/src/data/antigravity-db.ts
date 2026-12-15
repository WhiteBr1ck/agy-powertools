import { existsSync, readdirSync, type Dirent } from 'node:fs'
import { basename, join } from 'node:path'
import type { RawTurn } from '../metrics/aggregate'
import { readDatabase } from '../vendor/database.mjs'

type Generation = {
  index?: number
  executionId?: string | null
  requestId?: string | null
  stepIndices?: number[] | null
  modelName?: string | null
  responseModel?: string | null
  responseModelFull?: string | null
  inputTokens?: number | null
  cacheReadTokens?: number | null
  outputTokens?: number | null
}

type GenerationTime = {
  createdMs?: number | null
  viewableMs?: number | null
  finishedMs?: number | null
  completedMs?: number | null
  startedMs?: number | null
}

type Workspace = { name?: string | null; path?: string | null }
type WorkspaceDetails = {
  projectId?: string | null
  worktreeId?: string | null
  workspaces?: Workspace[] | null
}

type AntigravityDatabase = {
  generations?: Generation[] | null
  times?: Map<number, GenerationTime> | null
  workspace?: Workspace | null
  workspaceDetails?: WorkspaceDetails | null
}

function safeReaddir(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true })
  } catch {
    return []
  }
}

function token(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function resolveWorkspaceId(
  database: AntigravityDatabase,
  accountName: string
): string | null {
  return (
    database.workspaceDetails?.worktreeId ||
    database.workspaceDetails?.workspaces?.[0]?.path ||
    database.workspace?.path ||
    database.workspace?.name ||
    accountName ||
    null
  )
}

/**
 * Read the Antigravity conversation databases Orca keeps under
 * `agy-sessions/<account>/conversations/*.db`. The schedule is the same
 * Antigravity schema the original plugin parses (`gen_metadata`, `steps`,
 * `trajectory_metadata_blob`), so the vendored parser can decode per-request
 * input, cache, output, TTFT and duration.
 *
 * Read-only: `readDatabase` opens each database with `PRAGMA query_only=ON`.
 */
export function readAntigravityTurns(dataDir: string): RawTurn[] {
  const root = join(dataDir, 'agy-sessions')
  if (!existsSync(root)) return []

  const turns: RawTurn[] = []
  for (const account of safeReaddir(root)) {
    if (!account.isDirectory()) continue
    const accountDir = join(root, account.name)
    const conversationsDir = join(accountDir, 'conversations')
    if (!existsSync(conversationsDir)) continue

    for (const file of safeReaddir(conversationsDir)) {
      if (!file.isFile() || !file.name.endsWith('.db')) continue
      const conversationId = basename(file.name, '.db')

      let database: AntigravityDatabase | null = null
      // A WAL checkpoint can make the first snapshot inconsistent; retry once
      // instead of dropping a whole conversation from the dashboard.
      for (let attempt = 0; attempt < 2 && !database; attempt += 1) {
        try {
          database = readDatabase(accountDir, conversationId, {
            force: attempt > 0
          }) as AntigravityDatabase | null
        } catch {
          database = null
        }
      }
      if (!database) continue

      const workspaceId = resolveWorkspaceId(database, account.name)
      const times = database.times ?? new Map<number, GenerationTime>()

      for (const [position, generation] of (database.generations ?? []).entries()) {
        const stepIndices = Array.isArray(generation.stepIndices)
          ? generation.stepIndices
          : []
        const stepTimes = stepIndices
          .map((stepIndex) => times.get(stepIndex))
          .filter((time): time is GenerationTime => Boolean(time))

        const starts = stepTimes
          .map((time) => time.startedMs ?? time.createdMs)
          .map(finite)
          .filter((value): value is number => value !== null)
        const ends = stepTimes
          .map((time) => time.completedMs ?? time.finishedMs)
          .map(finite)
          .filter((value): value is number => value !== null)

        const generationId =
          generation.executionId ||
          generation.requestId ||
          `${conversationId}:${generation.index ?? position}`

        turns.push({
          id: `${account.name}:${generationId}`,
          sessionId: conversationId,
          turnId: generationId,
          provider: 'antigravity',
          model:
            generation.modelName ||
            generation.responseModel ||
            generation.responseModelFull ||
            null,
          workspaceId,
          startedAt: starts.length ? Math.min(...starts) : null,
          completedAt: ends.length ? Math.max(...ends) : null,
          inputTokens: token(generation.inputTokens),
          cacheReadTokens: token(generation.cacheReadTokens),
          cacheCreationTokens: 0,
          outputTokens: token(generation.outputTokens),
          state: null,
          outcome: null
        })
      }
    }
  }

  return turns
}
