import { assert, test } from 'orca/testing'
import { estimateCostUsd, modelKey } from './pricing'

test('strips the effort suffix and prices known models', () => {
  assert.equal(modelKey('gemini-4-neon-medium'), 'gemini-4-neon')
  assert.equal(modelKey('claude-opus-5-5-high'), 'claude-opus-5-5')
  assert.equal(modelKey('  Gemini 4 Neon  '), 'gemini-4-neon')

  const cost = estimateCostUsd({
    model: 'gemini-4-neon-medium',
    inputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    cacheCreationTokens: 0,
    outputTokens: 1_000_000
  })
  assert.ok(cost !== null && Math.abs(cost - 18.15) < 1e-9)
})

test('returns null for an unknown model instead of guessing', () => {
  const cost = estimateCostUsd({
    model: 'gpt-6.2-sol',
    inputTokens: 1_000_000,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 1_000_000
  })
  assert.equal(cost, null)
})
