import { afterEach, expect, test, vi } from 'vitest'
import { GitHubApi } from '../src/github/api.ts'
import {
  acceptIssueEvent,
  eligibleIssue,
  IssueEvent,
} from '../src/github/issue-source.ts'
import { createIntake } from '../src/intake.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { WebhookAdmission } from '../src/github/webhook.ts'
const route = {
  sourceId: 'github',
  projectId: '44',
  repoId: '44',
  repository: 'o/r',
  branch: 'main',
}
const issue = {
  number: 1,
  state: 'open',
  title: 'Request',
  body: 'body',
  updated_at: '2026-12-04T12:00:00Z',
  html_url: 'https://github.com/o/r/issues/1',
  labels: [{ name: 'dsh:implement' }],
}
afterEach(() => vi.unstubAllGlobals())
test('aborted streaming bodies settle before their reservation is released', async () => {
  const gate = new WebhookAdmission(1, 4096, 4096)
  const controller = new AbortController()
  let finished!: () => void
  const done = new Promise<void>((resolve) => {
    finished = resolve
  })
  const server = createServer(async (req) => {
    const release = gate.reserve()
    req.once('data', () => {
      controller.abort(Error('deadline'))
      expect(() => gate.reserve()).toThrow()
    })
    try {
      await expect(gate.read(req, controller.signal)).rejects.toThrow()
      expect(req.destroyed).toBe(true)
    } finally {
      release()
      finished()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('address missing')
  const client = request({
    hostname: '127.0.0.1',
    port: address.port,
    method: 'POST',
    headers: { 'content-length': '4000' },
  })
  const disconnected = new Promise<void>((resolve) =>
    client.on('error', () => resolve()),
  )
  client.write('partial body')
  try {
    await done
    await disconnected
    const release = gate.reserve()
    release()
  } finally {
    client.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
test('webhook and polling reuse one source and create one task for different delivery keys', async () => {
  const store = new SqliteStore(':memory:')
  const intake = createIntake(store, [route], {
    maxRequests: 5,
    maxInputBytes: 10000,
    maxRecordBytes: 10000,
  })
  const source = intake.register('github', async () => {
    throw Error('unused')
  })
  const api = new GitHubApi(
    'https://api.github.com',
    async () => 'secret',
    10000,
  )
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => new Response(JSON.stringify(issue))),
  )
  const input = await eligibleIssue(
    api,
    route,
    '1',
    'dsh:implement',
    new AbortController().signal,
  )
  expect((await source.submit(input!)).kind).toBe('accepted')
  const event = IssueEvent.parse({
    action: 'reopened',
    repository: { id: 44, full_name: 'o/r' },
    issue,
  })
  expect(
    await acceptIssueEvent(
      api,
      route,
      event,
      'delivery',
      'dsh:implement',
      source,
      new AbortController().signal,
    ),
  ).toBe(true)
  expect(store.count('tasks')).toBe(1)
  expect(intake.readers.size).toBe(1)
  await source.close()
  store.close()
})
test('same-second body edits produce distinct poll delivery keys and edited events only wake scanning', async () => {
  const api = new GitHubApi(
    'https://api.github.com',
    async () => 'secret',
    10000,
  )
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(issue)))
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ ...issue, body: 'new body' })),
    )
  vi.stubGlobal('fetch', fetcher)
  const a = await eligibleIssue(
    api,
    route,
    '1',
    'dsh:implement',
    new AbortController().signal,
  )
  const b = await eligibleIssue(
    api,
    route,
    '1',
    'dsh:implement',
    new AbortController().signal,
  )
  expect(a?.deliveryKey).not.toBe(b?.deliveryKey)
  const source = { submit: vi.fn() }
  const wake = vi.fn()
  expect(
    await acceptIssueEvent(
      api,
      route,
      IssueEvent.parse({
        action: 'edited',
        repository: { id: 44, full_name: 'o/r' },
        issue,
      }),
      'edited',
      'dsh:implement',
      source,
      new AbortController().signal,
      wake,
    ),
  ).toBe(false)
  expect(source.submit).not.toHaveBeenCalled()
  expect(wake).toHaveBeenCalledOnce()
})
