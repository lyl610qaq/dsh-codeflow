import { test, expect, vi } from 'vitest'
import { ConfigSchema } from '../src/config.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { GitHubInbox } from '../src/github/inbox.ts'
import { GitHubApi } from '../src/github/api.ts'
import { cutover, restoreIssue } from '../src/github/recovery.ts'
import { taskId } from '../src/ids.ts'
import { Task } from '../src/store.ts'
import example from '../config.example.json'
const config = ConfigSchema.parse({
  ...example,
  github: { ...example.github, triggerMode: 'webhook' },
})
const target = config.repositories[0]!
const id = taskId(target.sourceId, target.projectId, '7')
const task = Task.parse({
  id,
  target,
  input: {
    sourceProjectId: target.projectId,
    externalRequirementId: '7',
    title: 'prior',
    body: '',
    deliveryKey: 'old',
    revision: 'v1',
    sourceUrl: 'https://example.invalid',
  },
  revision: 3,
  attempts: 0,
  nextAt: 0,
  state: 'awaiting_merge',
  evidence: { prNumber: 17 },
})
const signal = new AbortController().signal
test('one-off cutover resumes from durable pages without starting a periodic scanner', async () => {
  const db = new SqliteStore(':memory:')
  const inbox = new GitHubInbox(db, config.github.delivery)
  const api = new GitHubApi('https://api.github.com', async () => '', 1024)
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValue({
      status: 200,
      headers: new Headers({ date: new Date().toUTCString() }),
      value: [{ number: 8 }, { number: 3, pull_request: {} }],
    })
  try {
    db.save(task)
    const step = () =>
      cutover({ store: db, inbox, config, api, target, signal, actor: 'owner' })
    expect((await step()).phase).toBe('issues')
    expect((await step()).phase).toBe('done')
    expect((await step()).phase).toBe('done')
    expect(get).toHaveBeenCalledTimes(1)
    expect(
      inbox
        .list(target.repoId, 10)
        .items.map((i) => i.number)
        .sort(),
    ).toEqual([17, 7, 8])
  } finally {
    db.close()
  }
})
test('recovery rejects stale revisions and manual cancellations and checks current eligibility', async () => {
  const store = new SqliteStore(':memory:')
  const api = new GitHubApi('https://api.github.com', async () => '', 1024)
  vi.spyOn(api, 'get').mockResolvedValue({
    status: 200,
    headers: new Headers(),
    value: {
      number: 7,
      title: 'latest',
      body: '',
      html_url: 'https://example.invalid',
      state: 'open',
      updated_at: 'v2',
      labels: ['dsh:implement'],
    },
  })
  const restore = (revision: number) =>
    restoreIssue({
      store,
      api,
      config,
      signal,
      id,
      revision,
      actor: 'owner',
      reason: 'verified',
    })
  try {
    store.save({ ...task, state: 'cancelled', evidence: {} })
    await expect(restore(3)).rejects.toThrow()
    store.save({
      ...task,
      state: 'cancelled',
      evidence: { issueIneligible: true },
    })
    await expect(restore(2)).rejects.toThrow()
    await restore(3)
    expect(store.task(id)).toMatchObject({
      state: 'queued',
      revision: 4,
      input: { title: 'latest' },
    })
    await expect(restore(3)).rejects.toThrow()
  } finally {
    store.close()
  }
})
