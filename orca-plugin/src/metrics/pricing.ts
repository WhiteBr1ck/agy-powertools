// Official Standard API prices, USD per million tokens, ported from the
// Antigravity plugin's lib/pricing.mjs. Output includes thinking tokens.
// Unknown models return null rather than a guessed price.
type Rate = {
  model: string
  input: number
  output: number
  cache: number
  cacheWrite?: number
}

const RATES: Rate[] = [
  { model: 'gemini-4-carbon', input: 2, cache: 0.1, output: 10 },
  { model: 'gemini-4-argon', input: 2, cache: 0.1, output: 10 },
  { model: 'gemini-4-neon', input: 3, cache: 0.15, output: 15 },
  { model: 'gemini-4-hydrogen', input: 1.5, cache: 0.075, output: 7.5 },
  { model: 'claude-opus-5-5', input: 4, output: 20, cache: 0.2, cacheWrite: 5 },
  { model: 'claude-sonnet-5-5', input: 2, output: 10, cache: 0.1, cacheWrite: 2.5 }
]

/** Lowercase, drop a parenthesised note, and strip the effort suffix Orca adds. */
export function modelKey(label: string | null | undefined): string {
  return String(label ?? '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/, '')
}

function findRate(model: string | null | undefined): Rate | null {
  const key = modelKey(model)
  if (!key) return null

  const exact = RATES.find((rate) => rate.model === key)
  if (exact) return exact

  let best: Rate | null = null
  for (const rate of RATES) {
    if (key === rate.model || key.startsWith(`${rate.model}-`)) {
      if (!best || rate.model.length > best.model.length) best = rate
    }
  }
  return best
}

export type CostInput = {
  model: string | null | undefined
  inputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  outputTokens: number
}

/** Estimated USD cost, or null when the model has no known rate. */
export function estimateCostUsd(tokens: CostInput): number | null {
  const rate = findRate(tokens.model)
  if (!rate) return null

  const input = Number.isFinite(tokens.inputTokens) ? tokens.inputTokens : 0
  const cacheRead = Number.isFinite(tokens.cacheReadTokens) ? tokens.cacheReadTokens : 0
  const cacheCreation = Number.isFinite(tokens.cacheCreationTokens) ? tokens.cacheCreationTokens : 0
  const output = Number.isFinite(tokens.outputTokens) ? tokens.outputTokens : 0
  const cacheWriteRate = rate.cacheWrite ?? rate.input

  const cost =
    (input * rate.input + cacheRead * rate.cache + cacheCreation * cacheWriteRate + output * rate.output) /
    1_000_000

  return Number.isFinite(cost) ? cost : null
}
