import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  BeamPalette,
  BubblePreset,
  SidebarBeamPalette,
  SidebarBeamStyle,
  UiConfig,
  UiPatch,
  UiStatus
} from '../protocol'
import { resolveOrcaDataDir } from '../data/orca-db'

const BEAM_PALETTES: BeamPalette[] = ['gemini', 'aurora', 'colorful', 'neon', 'accent', 'quota']
const SIDEBAR_PALETTES: SidebarBeamPalette[] = [
  'sync',
  'gemini',
  'aurora',
  'colorful',
  'neon',
  'accent'
]
const SIDEBAR_STYLES: SidebarBeamStyle[] = ['sweep', 'pulse-inner', 'pulse-outside']
const BUBBLE_PRESETS: BubblePreset[] = [
  'accent',
  'slate',
  'ocean',
  'sage',
  'sand',
  'plum',
  'custom'
]

const DEFAULTS: UiConfig = {
  version: 1,
  compact: true,
  userBubble: true,
  composerBeam: true,
  sidebarBeam: true,
  customCss: '',
  beamPalette: 'aurora',
  beamSpeed: 1,
  beamWidth: 2,
  beamIdleFade: true,
  sidebarStyle: 'sweep',
  sidebarPalette: 'sync',
  compactFontSize: 13,
  compactLineHeight: 1.3,
  compactFontWeight: 400,
  compactCodeFontSize: 12,
  compactGap: 4,
  compactParagraphGap: 0.25,
  bubblePreset: 'ocean',
  bubbleColor: '#2563eb',
  bubbleOpacity: 35,
  bubbleBorder: true,
  updatedAt: 0
}

const MAX_CUSTOM_CSS = 100_000

export function powertoolsDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveOrcaDataDir(env), 'agy-powertools')
}

export function uiConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(powertoolsDataDir(env), 'ui-config.json')
}

export function uiStatusPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(powertoolsDataDir(env), 'ui-status.json')
}

function ensureDir(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true })
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback
}

function sanitizePatch(patch: UiPatch | null | undefined): UiPatch {
  const clean: UiPatch = {}
  if (!patch || typeof patch !== 'object') return clean

  for (const key of ['compact', 'userBubble', 'composerBeam', 'sidebarBeam', 'bubbleBorder', 'beamIdleFade'] as const) {
    if (typeof patch[key] === 'boolean') clean[key] = patch[key]
  }
  if (typeof patch.customCss === 'string') {
    clean.customCss = patch.customCss.slice(0, MAX_CUSTOM_CSS)
  }
  if (patch.beamPalette !== undefined) {
    clean.beamPalette = oneOf(patch.beamPalette, BEAM_PALETTES, DEFAULTS.beamPalette)
  }
  if (patch.beamSpeed !== undefined) {
    clean.beamSpeed = clamp(patch.beamSpeed, 0.25, 2, DEFAULTS.beamSpeed)
  }
  if (patch.beamWidth !== undefined) {
    clean.beamWidth = clamp(patch.beamWidth, 1, 4, DEFAULTS.beamWidth)
  }
  if (patch.sidebarStyle !== undefined) {
    clean.sidebarStyle = oneOf(patch.sidebarStyle, SIDEBAR_STYLES, DEFAULTS.sidebarStyle)
  }
  if (patch.sidebarPalette !== undefined) {
    clean.sidebarPalette = oneOf(
      patch.sidebarPalette,
      SIDEBAR_PALETTES,
      DEFAULTS.sidebarPalette
    )
  }
  if (patch.compactFontSize !== undefined) {
    clean.compactFontSize = clamp(patch.compactFontSize, 12, 18, DEFAULTS.compactFontSize)
  }
  if (patch.compactLineHeight !== undefined) {
    clean.compactLineHeight = clamp(
      patch.compactLineHeight,
      1.2,
      1.8,
      DEFAULTS.compactLineHeight
    )
  }
  if (patch.compactFontWeight !== undefined) {
    clean.compactFontWeight = clamp(
      patch.compactFontWeight,
      300,
      700,
      DEFAULTS.compactFontWeight
    )
  }
  if (patch.compactCodeFontSize !== undefined) {
    clean.compactCodeFontSize = clamp(
      patch.compactCodeFontSize,
      10,
      16,
      DEFAULTS.compactCodeFontSize
    )
  }
  if (patch.compactGap !== undefined) {
    clean.compactGap = clamp(patch.compactGap, 0, 12, DEFAULTS.compactGap)
  }
  if (patch.compactParagraphGap !== undefined) {
    clean.compactParagraphGap = clamp(
      patch.compactParagraphGap,
      0,
      0.6,
      DEFAULTS.compactParagraphGap
    )
  }
  if (patch.bubblePreset !== undefined) {
    clean.bubblePreset = oneOf(patch.bubblePreset, BUBBLE_PRESETS, DEFAULTS.bubblePreset)
  }
  if (patch.bubbleColor !== undefined) {
    clean.bubbleColor =
      typeof patch.bubbleColor === 'string' && /^#[0-9a-f]{6}$/i.test(patch.bubbleColor)
        ? patch.bubbleColor
        : DEFAULTS.bubbleColor
  }
  if (patch.bubbleOpacity !== undefined) {
    clean.bubbleOpacity = clamp(patch.bubbleOpacity, 0, 100, DEFAULTS.bubbleOpacity)
  }

  return clean
}

export function readUiConfig(env: NodeJS.ProcessEnv = process.env): UiConfig {
  try {
    const raw = JSON.parse(readFileSync(uiConfigPath(env), 'utf8')) as Partial<UiConfig>
    return {
      ...DEFAULTS,
      ...sanitizePatch(raw),
      version: 1,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0
    }
  } catch {
    return { ...DEFAULTS }
  }
}

export function writeUiConfig(
  patch: UiPatch,
  env: NodeJS.ProcessEnv = process.env
): UiConfig {
  ensureDir(powertoolsDataDir(env))
  const next: UiConfig = {
    ...readUiConfig(env),
    ...sanitizePatch(patch),
    version: 1,
    updatedAt: Date.now()
  }
  writeFileSync(uiConfigPath(env), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

export function readUiStatus(env: NodeJS.ProcessEnv = process.env): UiStatus {
  try {
    const raw = JSON.parse(readFileSync(uiStatusPath(env), 'utf8')) as Partial<UiStatus>
    return {
      connected: raw.connected === true,
      appliedAt: typeof raw.appliedAt === 'number' ? raw.appliedAt : null,
      targets: typeof raw.targets === 'number' && raw.targets > 0 ? raw.targets : 0,
      error: typeof raw.error === 'string' && raw.error ? raw.error : null,
      version: typeof raw.version === 'string' ? raw.version : null
    }
  } catch {
    return { connected: false, appliedAt: null, targets: 0, error: null, version: null }
  }
}

export function writeUiStatus(
  status: UiStatus,
  env: NodeJS.ProcessEnv = process.env
): void {
  ensureDir(powertoolsDataDir(env))
  writeFileSync(uiStatusPath(env), `${JSON.stringify(status, null, 2)}\n`, 'utf8')
}
