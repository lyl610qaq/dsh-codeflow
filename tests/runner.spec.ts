import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { createIntake } from '../src/intake.ts'
import { createRunner } from '../src/runner.ts'
import { LylflowError } from '../src/error.ts'
import { Task } from '../src/store.ts'
import example from '../config.example.json'
test('Judge infrastructure retries are bounded independently of implementation repairLimit', async () => {
  const store = new SqliteStore(':memory:')
  const task = Task.parse({
    id: 'judge-task',
    target: example.repositories[0],
    input: {
      sourceProjectId: 'x',
      externalRequirementId: 'x',
      revision: '1',
      deliveryKey: 'x',
      title: 'x',
      body: 'x',
      sourceUrl: 'https://example.com',
    },
    state: 'writing_wiki',
    revision: 0,
    attempts: 0,
    evidence: {},
    nextAt: 0,
  })
  store.save(task)
  let calls = 0
  const runner = createRunner(
    store,
    {
      writing_wiki: async (task) => {
        task.evidence.evaluationRetry = {
          candidateId: 'one',
          attempts: ++calls,
          nextAt: 0,
          errorCode: 'LYLFLOW_EVALUATION_TIMEOUT',
        }
        throw new LylflowError('EVALUATION_RETRY', 'Judge timed out')
      },
    },
    { maxStages: 1, pollMs: 60000, repairLimit: 10, evaluationRetries: 2 },
  )
  try {
    for (let i = 0; i < 3; i++) {
      const current = store.task(task.id)!
      store.save({ ...current, nextAt: 0 })
      runner.wake()
      await runner.idle()
    }
    expect(calls).toBe(3)
    expect(store.task(task.id)).toMatchObject({
      state: 'blocked',
      resumeAt: 'writing_wiki',
      attempts: 0,
    })
  } finally {
    await runner.close()
    store.close()
  }
})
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
