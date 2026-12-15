// The panel <-> worker contract, declared once. Both sides read these types.
export type RangeKey = 'today' | '24h' | '7d' | '30d' | 'all'

export type SnapshotFilters = {
  range?: RangeKey
  provider?: string
  model?: string
  workspace?: string
  search?: string
  limit?: number
}

export type TokenTotals = {
  requests: number
  inputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  outputTokens: number
  totalTokens: number
  /** Null when no request in the view has a known price. */
  costUsd: number | null
  knownCostRequests: number
  cacheHitRate: number | null
  avgTps: number | null
}

export type ProviderStat = {
  provider: string
  requests: number
  tokens: number
  costUsd: number | null
}

export type ModelStat = {
  model: string
  requests: number
  tokens: number
  costUsd: number | null
}

export type WorkspaceStat = {
  workspaceId: string
  workspaceName: string
  requests: number
  tokens: number
  costUsd: number | null
}

export type DayStat = {
  day: string
  requests: number
  tokens: number
  costUsd: number | null
}

export type RequestRow = {
  id: string
  sessionId: string
  turnId: string | null
  provider: string | null
  model: string | null
  workspaceId: string | null
  workspaceName: string | null
  startedAt: number | null
  completedAt: number | null
  durationMs: number | null
  tps: number | null
  inputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  outputTokens: number
  totalTokens: number
  cacheHitRate: number | null
  costUsd: number | null
  state: string | null
  outcome: string | null
}

export type DashboardSnapshot = {
  available: boolean
  reason?: string
  dbPath: string
  generatedAt: number
  sessions: number
  items: number
  turns: number
  workspaceCount: number
  range: { key: RangeKey; from: number | null; to: number | null }
  totals: TokenTotals
  byProvider: ProviderStat[]
  byModel: ModelStat[]
  byWorkspace: WorkspaceStat[]
  byDay: DayStat[]
  requests: RequestRow[]
  options: {
    providers: string[]
    models: string[]
    workspaces: { id: string; name: string }[]
  }
}

export type BeamPalette = 'gemini' | 'aurora' | 'colorful' | 'neon' | 'accent' | 'quota'
export type SidebarBeamStyle = 'sweep' | 'pulse-inner' | 'pulse-outside'
export type SidebarBeamPalette = 'sync' | 'gemini' | 'aurora' | 'colorful' | 'neon' | 'accent'
export type BubblePreset = 'accent' | 'slate' | 'ocean' | 'sage' | 'sand' | 'plum' | 'custom'

export type UiConfig = {
  version: 1
  compact: boolean
  userBubble: boolean
  composerBeam: boolean
  sidebarBeam: boolean
  customCss: string
  beamPalette: BeamPalette
  beamSpeed: number
  beamWidth: number
  beamIdleFade: boolean
  sidebarStyle: SidebarBeamStyle
  sidebarPalette: SidebarBeamPalette
  compactFontSize: number
  compactLineHeight: number
  compactFontWeight: number
  compactCodeFontSize: number
  compactGap: number
  compactParagraphGap: number
  bubblePreset: BubblePreset
  bubbleColor: string
  bubbleOpacity: number
  bubbleBorder: boolean
  updatedAt: number
}

export type UiPatch = Partial<Omit<UiConfig, 'version' | 'updatedAt'>>

export type UiStatus = {
  connected: boolean
  appliedAt: number | null
  targets: number
  error: string | null
  version?: string | null
}

export type UiState = {
  config: UiConfig
  status: UiStatus
  /** Absolute path to the standalone injector, for the panel's fallback command. */
  injectorPath: string
  /** Command that launches Orca with the debug port the worker thread needs. */
  launchCommand: string
}

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Read the local Orca session database and return a filtered, aggregated snapshot. */
    'dashboard.snapshot': { input?: SnapshotFilters; output: DashboardSnapshot }
    /** A one-line summary for the command palette and status bar. */
    'dashboard.summary': { output: string }
    /** Read the UI tweak configuration and the injector's last status. */
    'ui.get': { output: UiState }
    /** Merge a UI tweak configuration and tell open panels. */
    'ui.set': { input: UiPatch; output: UiState }
    /** Toggle compact mode from the status bar. */
    'ui.toggleCompact': { output: UiState }
  }
  interface PluginPanelEvents {
    'ui.changed': UiState
  }
}
