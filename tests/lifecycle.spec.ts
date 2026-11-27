import { expect, test } from 'vitest'
import { createRunner } from '../src/runner.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { createIntake } from '../src/intake.ts'
import { WebhookAdmission } from '../src/github/webhook.ts'
test('one Host stage slot bounds different tasks and cancellation drains admitted work', async () => {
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
    { maxRequests: 2, maxInputBytes: 8192, maxRecordBytes: 4096 },
  ).register('a', async () => {
    throw Error('unused')
  })
  for (const n of [1, 2])
    await source.submit({
      sourceProjectId: '44',
      externalRequirementId: String(n),
      revision: '1',
      deliveryKey: String(n),
      title: 'task',
      body: 'task',
      sourceUrl: 'https://example.com',
    })
  let running = 0,
    peak = 0,
    cleaned = 0
  const runner = createRunner(
    store,
    {
      planning: async (_task, signal) => {
        running++
        peak = Math.max(peak, running)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        running--
        cleaned++
        return { kind: 'waiting' }
      },
    },
    { maxStages: 1, pollMs: 10000, repairLimit: 0 },
  )
  runner.wake()
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(peak).toBe(1)
  await runner.close()
  expect(running).toBe(0)
  expect(cleaned).toBe(1)
  store.close()
})
test('webhook capacity is reserved until release and release is idempotent', () => {
  const gate = new WebhookAdmission(1, 1024, 1024)
  const release = gate.reserve()
  expect(() => gate.reserve()).toThrow()
  release()
  release()
  expect(() => gate.reserve()).not.toThrow()
})
