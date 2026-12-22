import { expect, test, vi } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { createRunner } from '../src/runner.ts'
import { Task } from '../src/store.ts'
import { GitHubFailure } from '../src/github/api.ts'
import example from '../config.example.json'
const task = Task.parse({
  id: 'a',
  target: example.repositories[0],
  input: {
    sourceProjectId: '123456',
    externalRequirementId: '1',
    revision: '1',
    deliveryKey: '1',
    title: 'test',
    body: '',
    sourceUrl: 'https://example.invalid',
  },
  state: 'awaiting_merge',
  revision: 0,
  attempts: 0,
  nextAt: 0,
  evidence: { prNumber: 3 },
})
const limits = {
  maxStages: 1,
  pollMs: 30000,
  repairLimit: 0,
  webhook: true,
  mergeAttempts: 2,
}
test('a stale poll delay is bypassed on cutover, while a remote retry deadline is honored', () => {
  const db = new SqliteStore(':memory:')
  try {
    db.save({ ...task, nextAt: 500 })
    db.put('merges', 'a', { repoId: '123456', prNumber: 3, delivery: 'test' })
    expect(db.pendingIds(1, 100, true)).toEqual(['a'])
    db.save({ ...task, evidence: { mergePollFailures: 1 }, nextAt: 500 })
    expect(db.pendingIds(1, 100, true)).toEqual([])
    expect(db.pendingIds(1, 501, true)).toEqual(['a'])
  } finally {
    db.close()
  }
})
test('event mode parks open PRs before LIMIT while local work and signals can still run', async () => {
  const db = new SqliteStore(':memory:')
  db.save(task)
  db.save({ ...task, id: 'b', state: 'indexing' })
  let calls = 0
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  const runner = createRunner(
    db,
    {
      async awaiting_merge() {
        if (++calls === 1)
          db.put('merges', 'a', {
            repoId: '123456',
            prNumber: 3,
            delivery: 'new',
          })
        return { kind: 'waiting' }
      },
      async indexing() {
        return { kind: 'advance' }
      },
    },
    limits,
  )
  try {
    runner.wake()
    await runner.idle()
    expect(db.task('b')?.state).toBe('completed')
    await vi.advanceTimersByTimeAsync(7200000)
    await runner.idle()
    expect(calls).toBe(0)
    db.put('merges', 'a', { repoId: '123456', prNumber: 3, delivery: 'old' })
    runner.wake()
    await runner.idle()
    expect(calls).toBe(2)
    await vi.advanceTimersByTimeAsync(7200000)
    await runner.idle()
    expect(calls).toBe(2)
  } finally {
    await runner.close()
    vi.useRealTimers()
    db.close()
  }
})
test('merge transport failures stop after a bounded number of attempts', async () => {
  const db = new SqliteStore(':memory:')
  db.save(task)
  db.put('merges', 'a', { repoId: '123456', prNumber: 3, delivery: 'test' })
  let calls = 0
  const runner = createRunner(
    db,
    {
      async awaiting_merge() {
        calls++
        throw new GitHubFailure(502)
      },
    },
    limits,
  )
  try {
    for (let i = 0; i < 4; i++) {
      db.save({ ...db.task('a')!, nextAt: 0 })
      runner.wake()
      await runner.idle()
    }
    expect(calls).toBe(2)
    expect(db.task('a')?.state).toBe('blocked')
  } finally {
    await runner.close()
    db.close()
  }
})
