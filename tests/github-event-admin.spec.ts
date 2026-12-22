import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect, vi } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { ProjectCatalog } from '../src/wiki/layout.ts'
import { createKbApi } from '../src/wiki/kb-api.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { GitHubInbox } from '../src/github/inbox.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'

test('owner can inspect, reconcile and replay only the selected GitHub project', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lylflow-admin-'))
  const config = ConfigSchema.parse({
    ...example,
    dataRoot: dir,
    wikiRoot: join(dir, 'wiki'),
    wikiWeb: { access: 'local-owner', singleOwner: true },
    github: { ...example.github, triggerMode: 'webhook' },
  })
  const store = new SqliteStore(':memory:')
  const catalog = new ProjectCatalog(dir, config.wikiRoot, store)
  const wiki = new Wiki(
    config.wikiRoot,
    store,
    { maxBytes: 4096, pageSize: 4, exclusive: true },
    catalog,
  )
  const inbox = new GitHubInbox(store, config.github.delivery)
  const wake = vi.fn()
  const api = createKbApi({
    store,
    config,
    wiki,
    catalog,
    inbox,
    wake,
    initialize: async () => 'import',
  })
  const server = createServer((req, res) => {
    void api.route.handler(
      req,
      res,
      req.headers.authorization === 'ok' ? ({} as never) : undefined,
    )
  })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('No address')
    const path = 'http://127.0.0.1:' + addr.port + '/dsh-kb/api/github/'
    const call = (action: string, data?: unknown, kb = '123456') =>
      fetch(path + action + '?kb=repo-' + kb, {
        method: data ? 'POST' : 'GET',
        headers: { authorization: 'ok', 'content-type': 'application/json' },
        body: JSON.stringify(data),
      })
    expect((await fetch(path + 'events?kb=repo-123456')).status).toBe(401)
    expect((await call('events', undefined, '23')).status).toBe(403)
    const body = {
      event: 'issues',
      number: 7,
      reason: 'Recover missed delivery',
      key: 'request-1',
    }
    expect(
      (await call('reconcile', { ...body, url: 'https://other.invalid' }))
        .status,
    ).toBe(400)
    expect((await call('reconcile', body)).ok).toBe(true)
    expect((await call('reconcile', body)).ok).toBe(true)
    expect((await call('reconcile', { ...body, number: 8 })).status).toBe(409)
    const claim = inbox.claim()!
    expect(claim.number).toBe(7)
    inbox.fail(claim.id, claim.lease, 'FORBIDDEN')
    const page = await (await call('events')).json()
    expect(page.items).toHaveLength(1)
    expect(page.status.dead).toBe(1)
    expect(page.items[0].reason).toBeUndefined()
    const replay = {
      id: claim.id,
      key: 'request-2',
      reason: 'permission repaired',
      attempts: claim.attempts,
    }
    expect(
      (await call('events/replay', { ...replay, attempts: 0 })).status,
    ).toBe(409)
    expect((await call('events/replay', replay)).ok).toBe(true)
    expect((await call('events/replay', replay)).ok).toBe(true)
    expect(inbox.status('123456').pending).toBe(1)
    expect(wake).toHaveBeenCalled()
  } finally {
    await api.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await wiki.close()
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})
