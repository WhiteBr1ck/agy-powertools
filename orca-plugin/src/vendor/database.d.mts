// Minimal typings for the vendored Antigravity parser (src/vendor/database.mjs).
// The parser is copied from agy-powertools (MIT); see NOTICE.md.

export type GenerationTime = {
  createdMs?: number | null
  viewableMs?: number | null
  finishedMs?: number | null
  completedMs?: number | null
  startedMs?: number | null
  toolCallId?: string
}

export type Generation = {
  index: number
  executionId?: string
  error?: string
  stepIndices: number[]
  modelName?: string
  responseModel?: string
  responseModelFull?: string
  apiProvider?: number | null
  serviceTier?: string
  modelEnum?: number | null
  executionModelEnum?: number | null
  role?: string
  providerInputTokens?: number | null
  inputTokens?: number | null
  cacheReadTokens?: number | null
  outputTokens?: number | null
  thinkingTokens?: number
  responseTokens?: number
  requestId?: string
  retries?: number
  retryErrors?: string[]
  ttftMs?: number | null
  streamingMs?: number | null
  context?: unknown
}

export type Workspace = { name: string; path: string; gitRootPath?: string; repoName?: string; recordedBranch?: string }

export type WorkspaceDetails = {
  projectId?: string
  worktreeId?: string
  workspaces?: Workspace[]
}

export type AntigravityDatabase = {
  generations: Generation[]
  times: Map<number, GenerationTime>
  checkpointSteps: unknown[]
  latestCheckpoint: unknown
  checkpointRequests: unknown[]
  workspace: Workspace | null
  workspaceDetails: WorkspaceDetails | null
  plannerToolCallIds: Map<number, string[]>
}

export function readDatabase(
  appDataDir: string,
  conversationId: string,
  options?: Record<string, unknown>
): AntigravityDatabase | null

export const hasSqlite: boolean
export const DEFAULT_MAX_STAGE_SNAPSHOT_BYTES: number
