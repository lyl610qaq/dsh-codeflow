import { test, expect, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { ConfigSchema } from '../src/config.ts'
import { receiveDelivery } from '../src/github/receive.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { GitHubInbox } from '../src/github/inbox.ts'

const spec = JSON.parse(readFileSync('config.example.json', 'utf8'))
const config = ConfigSchema.parse(spec)
const repo = { id: 123456, full_name: 'owner/repository' }
const issue = {
  repository: repo,
  action: 'labeled',
  label: { name: 'dsh:implement' },
  issue: { number: 42, body: 'private' },
}
const sha = 'a'.repeat(40)
const enqueue = vi.fn().mockReturnValue('accepted')
test('authentication precedes deduplication and a conflicting delivery cannot hide in ignored actions', () => {
  const db = new SqliteStore(':memory:')
  try {
    const inbox = new GitHubInbox(db, config.github.delivery)
    const send = (name: string, label: string, deadline = Infinity) => {
      const body = Buffer.from(
        JSON.stringify({ ...issue, label: { name: label } }),
      )
      return receiveDelivery(
        config,
        inbox,
        {
          'content-type': 'application/json',
          'x-github-event': name,
          'x-github-delivery': '232a04d4-d305-11ee-9001-0242ac120002',
          'x-hub-signature-256':
            'sha256=' + createHmac('sha256', 'test').update(body).digest('hex'),
        },
        body,
        'test',
        deadline,
      )
    }
    expect(send('issues', 'dsh:implement', 0)).toBe(503)
    expect(send('issues', 'dsh:implement')).toBe(202)
    expect(send('issues', 'dsh:implement')).toBe(200)
    expect(send('pull_request', 'dsh:implement')).toBe(409)
    expect(send('issues', 'other')).toBe(409)
  } finally {
    db.close()
  }
})
function submit(
  event: string,
  value: object,
  headers: Record<string, string> = {},
) {
  const body = Buffer.from(JSON.stringify(value))
  return receiveDelivery(
    config,
    { enqueue, prior: () => undefined },
    {
      'content-type': 'application/json; charset=utf-8',
      'x-github-delivery': '232a04d4-d305-11ee-9001-0242ac120002',
      'x-github-event': event,
      'x-hub-signature-256':
        'sha256=' + createHmac('sha256', 'test').update(body).digest('hex'),
      ...headers,
    },
    body,
    'test',
  )
}
test('mode is opt-in, excludes scans and requires unambiguous routes', () => {
  expect(config.github.triggerMode).toBe('legacy')
  const github = {
    ...spec.github,
    triggerMode: 'webhook',
    issueWatch: { enabled: false },
  }
  expect(ConfigSchema.safeParse({ ...spec, github }).success).toBe(true)
  expect(
    ConfigSchema.safeParse({
      ...spec,
      github: { ...github, delivery: { maxBytes: 1 } },
    }).success,
  ).toBe(false)
  expect(
    ConfigSchema.safeParse({
      ...spec,
      github: { ...github, credentialRef: spec.webhook.secretRef },
    }).success,
  ).toBe(false)
  expect(
    ConfigSchema.safeParse({
      ...spec,
      github: { ...github, issueWatch: { enabled: true } },
    }).success,
  ).toBe(false)
  expect(
    ConfigSchema.safeParse({
      ...spec,
      github,
      repositories: [
        spec.repositories[0],
        { ...spec.repositories[0], projectId: 'two' },
      ],
    }).success,
  ).toBe(false)
  expect(
    ConfigSchema.safeParse({
      ...spec,
      github,
      repositories: [
        spec.repositories[0],
        {
          ...spec.repositories[0],
          sourceId: 'custom',
          repoId: '22',
          projectId: 'other',
        },
      ],
    }).success,
  ).toBe(false)
})
test('only signed mapped events enter the inbox, without issue bodies', () => {
  enqueue.mockClear()
  expect(submit('issues', issue, { 'x-hub-signature-256': 'wrong' })).toBe(401)
  expect(submit('issues', issue, { 'content-type': 'text/plain' })).toBe(415)
  expect(submit('issues', issue, { 'x-github-event': 'issues, push' })).toBe(
    400,
  )
  expect(submit('ping', {})).toBe(204)
  expect(submit('issues', { ...issue, repository: { ...repo, id: 987 } })).toBe(
    204,
  )
  expect(submit('issues', { ...issue, issue: {} })).toBe(400)
  expect(submit('issues', { ...issue, label: { name: 'wrong' } })).toBe(204)
  expect(enqueue).not.toHaveBeenCalled()
  expect(submit('issues', issue)).toBe(202)
  expect(enqueue.mock.calls[0]![0]).toMatchObject({
    repoId: '123456',
    number: 42,
    event: 'issues',
  })
  expect(JSON.stringify(enqueue.mock.calls)).not.toContain('private')
  for (const [outcome, code] of [
    ['duplicate', 200],
    ['conflict', 409],
    ['full', 429],
  ]) {
    enqueue.mockReturnValueOnce(outcome)
    expect(submit('issues', issue)).toBe(code)
  }
  enqueue.mockImplementationOnce(() => {
    throw Error('storage')
  })
  expect(submit('issues', issue)).toBe(503)
})
test('validates pull identities, suite heads and target branch pushes', () => {
  const pull_request = {
    number: 6,
    base: { ref: 'main', repo },
    head: { ref: 'branch', repo, sha },
  }
  expect(
    submit('pull_request', {
      repository: repo,
      action: 'closed',
      pull_request,
    }),
  ).toBe(202)
  expect(
    submit('pull_request', {
      repository: repo,
      action: 'synchronize',
      pull_request: {
        ...pull_request,
        head: { ref: 'branch', repo: { id: 34 }, sha },
      },
    }),
  ).toBe(204)
  expect(
    submit('check_suite', {
      repository: repo,
      action: 'completed',
      check_suite: { id: 1, head_sha: sha },
    }),
  ).toBe(202)
  config.repositories[0]!.knowledgeManifest = 'wiki.json'
  expect(
    submit('push', {
      repository: repo,
      ref: 'refs/heads/other',
      after: sha,
      deleted: false,
    }),
  ).toBe(204)
  expect(
    submit('push', {
      repository: repo,
      ref: 'refs/heads/main',
      after: sha,
      deleted: false,
    }),
  ).toBe(202)
})
