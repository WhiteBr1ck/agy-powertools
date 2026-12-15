// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('answers a dashboard snapshot from the local Orca database', async () => {
  const host = mockHost({ settings: { refreshSeconds: 5, language: 'en' } })
  const worker = await mountWorker(main, { host })

  const snapshot = await worker.request('dashboard.snapshot', { range: 'all' })
  assert.equal(typeof snapshot.available, 'boolean')
  assert.equal(typeof snapshot.totals.requests, 'number')
  assert.ok(Array.isArray(snapshot.byProvider))
  assert.ok(Array.isArray(snapshot.byModel))
  assert.ok(Array.isArray(snapshot.byWorkspace))
  assert.ok(Array.isArray(snapshot.byDay))
  assert.ok(Array.isArray(snapshot.requests))

  const filtered = await worker.request('dashboard.snapshot', { range: 'all', provider: 'codex' })
  assert.ok(filtered.totals.requests <= snapshot.totals.requests)

  const summary = await worker.request('dashboard.summary')
  assert.match(summary, /^Powertools: /)

  await worker.deactivate()
})
