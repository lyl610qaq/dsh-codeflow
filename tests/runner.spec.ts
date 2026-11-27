import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { createIntake } from '../src/intake.ts'
import { createRunner } from '../src/runner.ts'
test('a failed check blocks publishing and shutdown waits for an active stage', async () => {
  const store = new SqliteStore(':memory:')
  const source = createIntake(
    store,
    [
      {
        sourceId: 'a',
        projectId: '44',
        repoId: '44',
        repository: 'o/r',
        branch: 'main',
      },
    ],
    { maxRequests: 2, maxInputBytes: 4096, maxRecordBytes: 2048 },
  ).register('a', async () => {
    throw Error('unused')
  })
  const receipt = await source.submit({
    sourceProjectId: '44',
    externalRequirementId: '1',
    revision: '1',
    deliveryKey: 'd',
    title: 'x',
    body: 'x',
    sourceUrl: 'https://example.com',
  })
  let published = 0
  const runner = createRunner(
    store,
    {
      planning: async () => ({ kind: 'advance', evidence: { plan: 'ok' } }),
      implementing: async () => ({
        kind: 'advance',
        evidence: { commit: 'abc' },
      }),
      verifying: async () => ({ kind: 'blocked', error: 'unit failed' }),
      publishing: async () => {
        published++
        return { kind: 'advance' }
      },
    },
    { maxStages: 1, pollMs: 5, repairLimit: 0 },
  )
  runner.wake()
  await runner.idle()
  expect(store.task(receipt.taskId!)?.state).toBe('blocked')
  expect(published).toBe(0)
  await runner.close()
  store.close()
})
