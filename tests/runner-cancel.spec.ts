import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { createRunner } from '../src/runner.ts'

test('cancel drains a stage without admitting it again before the cancellation is saved', async () => {
  const store = new SqliteStore(':memory:')
  store.put('tasks', 'task', {
    id: 'task',
    target: {
      sourceId: 's',
      projectId: '44',
      repoId: '44',
      repository: 'o/r',
      branch: 'main',
    },
    input: {
      sourceProjectId: '44',
      externalRequirementId: '1',
      revision: '1',
      deliveryKey: '1',
      title: 'A',
      body: 'A',
      sourceUrl: 'https://example.invalid',
    },
    state: 'planning',
    revision: 0,
    attempts: 0,
    nextAt: 0,
    evidence: {},
  })
  let entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  let calls = 0
  const runner = createRunner(
    store,
    {
      planning: async (_task, signal) => {
        calls++
        entered()
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return { kind: 'waiting' }
      },
    },
    { maxStages: 1, pollMs: 10000, repairLimit: 0 },
  )
  try {
    runner.wake()
    await started
    await runner.cancel('task', false)
    expect(calls).toBe(1)
    expect(store.task('task')?.state).toBe('cancelled')
  } finally {
    await runner.close()
    store.close()
  }
})
