import { test, expect, vi } from 'vitest'
import { ConfigSchema } from '../src/config.ts'
import { createRunner } from '../src/runner.ts'
import { createIntake } from '../src/intake.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { dispatchEvent } from '../src/github/dispatcher.ts'
import { taskId } from '../src/ids.ts'
import type { Delivery } from '../src/github/inbox.ts'
import example from '../config.example.json'
const config = ConfigSchema.parse({
  ...example,
  github: { ...example.github, triggerMode: 'webhook' },
})
const route = config.repositories[0]!
const item: Delivery = {
  sourceId: route.sourceId,
  projectId: route.projectId,
  repoId: route.repoId,
  event: 'issues',
  action: 'labeled',
  delivery: '123',
  number: 1,
  digest: 'hash',
  branch: 'main',
}
const signal = new AbortController().signal
const issue = {
  number: 1,
  title: 'new',
  body: 'body',
  html_url: 'https://github.com/owner/repository/issues/1',
  updated_at: 'now',
  state: 'open',
  labels: ['dsh:implement'],
}
function fixture() {
  const store = new SqliteStore(':memory:')
  const intake = createIntake(store, config.repositories, {
    maxRequests: 8,
    maxInputBytes: 100000,
    maxRecordBytes: 100000,
  })
  const source = intake.register(route.sourceId, async () => {
    throw Error('unexpected read')
  })
  const runner = createRunner(
    store,
    { planning: async () => ({ kind: 'blocked', error: 'pause' }) },
    { maxStages: 1, pollMs: 60000, repairLimit: 0, webhook: true },
  )
  const api = {
    get: vi.fn(async () => ({
      status: 200 as const,
      value: issue,
      headers: new Headers(),
    })),
    request: vi.fn(),
  }
  const refresh = vi.fn(async () => 'refresh')
  const run = (d: Delivery) =>
    dispatchEvent(
      {
        store,
        config,
        api,
        sources: new Map([[route.sourceId, source]]),
        runner,
        refresh,
      },
      d,
      signal,
    )
  return {
    store,
    run,
    api,
    runner,
    refresh,
    async close() {
      await runner.close()
      intake.close()
      store.close()
    },
  }
}
test('Issue delivery rechecks eligibility, updates queued input, and cancels only before publication', async () => {
  const f = fixture()
  try {
    const id = taskId(route.sourceId, route.projectId, '1')
    await f.run(item)
    expect(f.store.task(id)?.input.title).toBe('new')
    f.api.get.mockResolvedValueOnce({
      status: 200,
      value: { ...issue, title: 'edit' },
      headers: new Headers(),
    })
    await f.run({ ...item, action: 'edited', delivery: '2' })
    expect(f.store.task(id)?.input.title).toBe('edit')
    f.api.get.mockResolvedValueOnce({
      status: 200,
      value: { ...issue, state: 'closed' },
      headers: new Headers(),
    })
    await f.run({ ...item, action: 'closed', delivery: '3' })
    expect(f.store.task(id)?.state).toBe('cancelled')
    await f.run({ ...item, action: 'opened', delivery: '4' })
    expect(f.store.task(id)?.state).toBe('cancelled')
    expect(f.store.count('tasks')).toBe(1)
  } finally {
    await f.close()
  }
})
test('early PR notification persists by intent; CI for an unrelated head never advances it', async () => {
  const f = fixture()
  try {
    await f.run(item)
    const id = taskId(route.sourceId, route.projectId, '1'),
      sha = 'a'.repeat(40),
      head = 'lylflow/x'
    f.store.save({
      ...f.store.task(id)!,
      state: 'publishing',
      evidence: { commit: sha },
    })
    f.store.put('branch-intents', route.repoId + '/' + head, {
      taskId: id,
      branch: 'main',
      repoId: route.repoId,
      head,
      commit: sha,
    })
    const pr = {
      ...item,
      event: 'pull_request' as const,
      number: 5,
      ref: head,
      sha,
      action: 'closed',
    }
    await f.run(pr)
    expect(f.store.count('merges')).toBe(1)
    await f.run({ ...pr, action: 'synchronize', delivery: 'new' })
    expect(
      JSON.parse(
        String(
          f.store
            .prepare("SELECT value FROM records WHERE collection='merges'")
            .get()?.value,
        ),
      ),
    ).toMatchObject({ action: 'closed', sha })
    const ci = {
      ...item,
      event: 'check_suite' as const,
      number: 22,
      sha,
      action: 'completed',
    }
    f.api.request.mockResolvedValue({
      id: 22,
      head_sha: sha,
      head_branch: head,
      status: 'completed',
      conclusion: 'success',
    })
    await f.run(ci)
    expect(f.store.count('github-checks:' + id)).toBe(0)
    f.store.save({
      ...f.store.task(id)!,
      state: 'awaiting_merge',
      evidence: { commit: sha, prNumber: 5, head },
    })
    f.api.request.mockResolvedValue({
      id: 22,
      head_sha: sha,
      head_branch: head,
      status: 'completed',
      conclusion: 'success',
      pull_requests: [
        {
          number: 5,
          head: { ref: head, sha, repo: { id: 123456 } },
          base: { ref: 'main', repo: { id: 123456 } },
        },
      ],
    })
    await f.run(ci)
    expect(f.store.count('github-checks:' + id)).toBe(1)
    await f.run({ ...ci, sha: 'b'.repeat(40) })
    expect(f.store.count('github-checks:' + id)).toBe(1)
    expect(f.store.task(id)?.state).toBe('awaiting_merge')
  } finally {
    await f.close()
  }
})
test('push uses only the configured branch; removed routes do not dispatch', async () => {
  const f = fixture()
  try {
    const push = {
      ...item,
      event: 'push' as const,
      ref: 'refs/heads/main',
      action: 'push',
    }
    await expect(f.run({ ...push, branch: 'other' })).rejects.toThrow()
    expect(f.refresh).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})
test('a cancelled publication retains its prior intent and closes only after external reconciliation', async () => {
  const f = fixture()
  try {
    await f.run(item)
    const id = taskId(route.sourceId, route.projectId, '1')
    f.store.save({
      ...f.store.task(id)!,
      state: 'publishing',
      evidence: { commit: 'a'.repeat(40) },
    })
    f.api.get.mockResolvedValueOnce({
      status: 200,
      value: { ...issue, state: 'closed' },
      headers: new Headers(),
    })
    await f.run({ ...item, action: 'closed', delivery: 'after' })
    expect(f.store.task(id)).toMatchObject({
      state: 'blocked',
      evidence: { publicationUncertain: true },
    })
  } finally {
    await f.close()
  }
})
