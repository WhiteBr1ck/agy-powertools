import { assert, test } from 'orca/testing'
import { buildSnapshot, type Dataset } from './aggregate'

const dataset: Dataset = {
  available: true,
  dbPath: 'test.db',
  generatedAt: 0,
  sessions: 2,
  items: 4,
  workspaceCount: 2,
  turns: [
    {
      id: 'a',
      sessionId: 's1',
      turnId: 't1',
      provider: 'codex',
      model: 'gpt-6.2-sol',
      workspaceId: 'p1::C:/work/alpha',
      startedAt: 1_000,
      completedAt: 3_000,
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 500_000,
      state: 'completed',
      outcome: 'success'
    },
    {
      id: 'b',
      sessionId: 's2',
      turnId: 't2',
      provider: 'antigravity',
      model: 'gemini-4-neon-medium',
      workspaceId: 'p2::C:/work/beta',
      startedAt: 4_000,
      completedAt: 8_000,
      inputTokens: 2_000_000,
      cacheReadTokens: 1_000_000,
      cacheCreationTokens: 0,
      outputTokens: 1_000_000,
      state: 'completed',
      outcome: 'success'
    }
  ]
}

test('aggregates totals, cache hit rate, cost and distributions', () => {
  const snapshot = buildSnapshot(dataset, { range: 'all' })

  assert.equal(snapshot.totals.requests, 2)
  assert.equal(snapshot.totals.inputTokens, 3_000_000)
  assert.equal(snapshot.totals.cacheReadTokens, 1_000_000)
  assert.equal(snapshot.totals.outputTokens, 1_500_000)
  assert.equal(snapshot.totals.totalTokens, 5_500_000)
  assert.ok(Math.abs((snapshot.totals.cacheHitRate ?? 0) - 0.25) < 1e-9)
  assert.ok(Math.abs((snapshot.totals.avgTps ?? 0) - 250_000) < 1e-6)
  assert.ok(Math.abs((snapshot.totals.costUsd ?? 0) - 21.15) < 1e-9)

  assert.equal(snapshot.byProvider.length, 2)
  assert.equal(snapshot.byProvider[0].provider, 'antigravity')
  assert.equal(snapshot.byWorkspace[0].workspaceName, 'beta')
  assert.equal(snapshot.byDay.length, 1)
  assert.deepEqual(snapshot.options.providers, ['antigravity', 'codex'])
})

test('filters by provider, workspace and search', () => {
  assert.equal(buildSnapshot(dataset, { provider: 'codex' }).totals.requests, 1)
  assert.equal(buildSnapshot(dataset, { workspace: 'p2::C:/work/beta' }).totals.requests, 1)
  assert.equal(buildSnapshot(dataset, { search: 'alpha' }).totals.requests, 1)
  assert.equal(buildSnapshot(dataset, { range: 'today' }).totals.requests, 0)
})
