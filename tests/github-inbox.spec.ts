import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { z } from 'zod'
import { SqliteStore } from '../src/sqlite-store.ts'
import { GitHubInbox, type Delivery } from '../src/github/inbox.ts'

function disk() {
  const root = mkdtempSync(join(tmpdir(), 'lylflow-inbox-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'state.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE records (collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(collection,id)) STRICT;
    INSERT INTO records VALUES('raw','original','"retained"',10);
    PRAGMA user_version=5;
  `)
  db.close()
  return path
}

test('object signals serialize retries, rotate projects and coalesce only unclaimed pushes', () => {
  const { inbox, at } = setup()
  const push = { ...d, event: 'push' as const, ref: 'refs/heads/main' }
  for (const delivery of ['first', 'second'])
    inbox.enqueue({ ...push, delivery })
  inbox.enqueue({ ...d, delivery: 'i1', number: 1 })
  inbox.enqueue({ ...d, repoId: 'other', delivery: 'other' })
  const newest = inbox.claim()!
  expect(newest.delivery).toBe('second')
  inbox.fail(newest.id, newest.lease, 'NETWORK', 500)
  inbox.enqueue({ ...push, delivery: 'third' })
  const other = inbox.claim()!
  expect(other.repoId).toBe('other')
  inbox.complete(other.id, other.lease, 'applied')
  const issue = inbox.claim()!
  expect(issue.delivery).toBe('i1')
  inbox.complete(issue.id, issue.lease, 'applied')
  expect(inbox.claim()).toBeUndefined()
  at(501)
  const again = inbox.claim()!
  expect(again.delivery).toBe('second')
  inbox.complete(again.id, again.lease, 'applied')
  expect(inbox.claim()?.delivery).toBe('third')
})
test('v5 records and a verified v5 snapshot survive a v6 upgrade', () => {
  const path = disk()
  const store = new SqliteStore(path)
  expect(store.get('raw', 'original', z.string())).toBe('retained')
  store.close()
  const db = new DatabaseSync(path)
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  db.close()
  expect(version).toBe(6)
  const copy = new DatabaseSync(path + '.v5-backup.sqlite', { readOnly: true })
  expect(copy.prepare('PRAGMA user_version').get()?.user_version).toBe(5)
  expect(copy.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok')
  expect(copy.prepare('SELECT value FROM records').get()?.value).toBe(
    '"retained"',
  )
  copy.close()
})

test('v5 migration stops if the backup has the right version but no records table', () => {
  const path = disk()
  const copy = new DatabaseSync(path + '.v5-backup.sqlite')
  copy.exec('PRAGMA user_version=5')
  copy.close()
  expect(() => new SqliteStore(path).close()).toThrow('backup is invalid')
  const db = new DatabaseSync(path)
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(5)
  db.close()
})

test('schema installation failure rolls back all new tables and version changes', () => {
  const path = disk()
  let db = new DatabaseSync(path)
  db.exec('CREATE TABLE github_deliveries (unexpected TEXT)')
  db.close()
  expect(() => new SqliteStore(path).close()).toThrow()
  db = new DatabaseSync(path)
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(5)
  expect(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE name='active_imports'")
      .get(),
  ).toBeUndefined()
  db.close()
})

const d: Delivery = {
  sourceId: 'github',
  projectId: 'example',
  repoId: '123',
  delivery: 'one',
  event: 'issues',
  action: 'opened',
  number: 1,
  digest: 'a'.repeat(64),
}
const limits = {
  maxRecords: 10,
  maxBytes: 10000,
  retentionMs: 100,
  maxAttempts: 3,
  initialBackoffMs: 10,
  maxBackoffMs: 15,
}
function setup(overrides: Partial<typeof limits> = {}) {
  let now = 100
  const path = disk()
  const open = () => {
    const store = new SqliteStore(path)
    const inbox = new GitHubInbox(
      store,
      { ...limits, ...overrides },
      () => now,
      () => 0.5,
    )
    return { store, inbox }
  }
  let host = open()
  onTestFinished(() => host.store.close())
  return {
    ...host,
    at: (time: number) => {
      now = time
    },
    restart: () => {
      host.store.close()
      host = open()
      host.inbox.recover()
      return host.inbox
    },
    path,
  }
}

test('duplicate and conflicting deliveries resolve before capacity on independent connections', async () => {
  const { inbox, path, restart } = setup({ maxRecords: 1 })
  const second = new SqliteStore(path)
  try {
    const other = new GitHubInbox(second, { ...limits, maxRecords: 1 })
    expect(
      await Promise.all(
        [inbox, other].map((i) => Promise.resolve().then(() => i.enqueue(d))),
      ),
    ).toEqual(['accepted', 'duplicate'])
    expect(other.enqueue({ ...d, event: 'push' })).toBe('conflict')
    expect(inbox.enqueue({ ...d, digest: 'b' })).toBe('conflict')
    expect(inbox.enqueue({ ...d, sourceId: 'mirror' })).toBe('full')
    expect(inbox.enqueue({ ...d, repoId: '456' })).toBe('full')
    expect(other.claim()).toMatchObject(d)
    expect(inbox.claim()).toBeUndefined()
  } finally {
    second.close()
  }
  expect(restart().enqueue(d)).toBe('duplicate')
})

test('intake persists only routing fields and accounts for encoded bytes on restart', () => {
  const { inbox, restart, store } = setup({ maxBytes: 1100 })
  const manual = {
    ...d,
    manual: true,
    actor: 'operator',
    reason: 'audit',
    branch: 'main',
    payload: 'secret'.repeat(500),
  }
  expect(inbox.enqueue(manual)).toBe('accepted')
  expect(
    store.prepare('SELECT data FROM github_deliveries').get()?.data,
  ).not.toContain('secret')
  const next = restart()
  expect(next.enqueue({ ...d, delivery: 'two', ref: '哈'.repeat(200) })).toBe(
    'full',
  )
  expect(next.list(d.repoId, 1).items[0]).not.toHaveProperty('actor')
  expect(next.list(d.repoId, 1).items[0]).not.toHaveProperty('digest')
  expect(next.claim()).toMatchObject({
    ...d,
    manual: true,
    actor: 'operator',
    reason: 'audit',
    branch: 'main',
  })
})

test('only expired applied or ignored deliveries make room, based on completion time', () => {
  const { inbox, at } = setup({ maxRecords: 3 })
  for (const delivery of ['one', 'two', 'three'])
    inbox.enqueue({ ...d, delivery })
  at(200)
  for (const outcome of ['applied', 'ignored'] as const) {
    const c = inbox.claim()!
    inbox.complete(c.id, c.lease, outcome)
  }
  const failed = inbox.claim()!
  inbox.fail(failed.id, failed.lease, 'AUTH')
  at(300)
  expect(inbox.enqueue({ ...d, delivery: 'four' })).toBe('full')
  at(301)
  expect(inbox.enqueue({ ...d, delivery: 'four' })).toBe('accepted')
  expect(inbox.status(d.repoId)).toMatchObject({
    dead: 1,
    pending: 1,
    applied: 0,
    ignored: 0,
  })
})

test('recovery fences previous callbacks and consumes a bounded attempt per abandoned claim', () => {
  const { inbox, restart } = setup({ maxAttempts: 2 })
  inbox.enqueue(d)
  const old = inbox.claim()!
  inbox.recover()
  expect(inbox.claim()).toBeUndefined()
  const resumed = restart()
  const current = resumed.claim()!
  expect(current.attempts).toBe(2)
  expect(() => resumed.complete(old.id, old.lease, 'applied')).toThrow(/lease/i)
  expect(() => resumed.fail(old.id, old.lease, 'AUTH')).toThrow(/lease/i)
  expect(resumed.status(d.repoId).processing).toBe(1)
  const final = restart()
  expect(final.claim()).toBeUndefined()
  expect(final.status(d.repoId).dead).toBe(1)
})

test('retry deadlines survive restart, respect server hints and stop at the configured limit', () => {
  const { inbox, restart, at } = setup()
  inbox.enqueue(d)
  let c = inbox.claim()!
  inbox.fail(c.id, c.lease, 'BUSY', 200)
  at(199)
  const next = restart()
  expect(next.claim()).toBeUndefined()
  at(200)
  c = next.claim()!
  next.fail(c.id, c.lease, 'NETWORK', 0)
  const due = next.list(d.repoId, 1).items[0]!.nextAt!
  expect(due).toBeGreaterThan(200)
  expect(due).toBeLessThanOrEqual(215)
  at(due - 1)
  expect(next.claim()).toBeUndefined()
  at(due)
  c = next.claim()!
  next.fail(c.id, c.lease, 'NETWORK', 0)
  expect(next.status(d.repoId)).toMatchObject({
    dead: 1,
    retryWait: 0,
    lastErrorCode: 'NETWORK',
  })
  at(10000)
  expect(next.claim()).toBeUndefined()
})

test('completion and signal writes commit together or roll back together', () => {
  const { inbox, store } = setup()
  inbox.enqueue(d)
  const c = inbox.claim()!
  expect(() =>
    store.transaction(() => {
      store.put('signals', 'one', 1)
      inbox.complete(c.id, c.lease, 'applied', 'task')
      throw new Error('abort')
    }),
  ).toThrow('abort')
  expect(store.count('signals')).toBe(0)
  expect(inbox.status(d.repoId).processing).toBe(1)
  store.transaction(() => {
    store.put('signals', 'one', 1)
    inbox.complete(c.id, c.lease, 'applied', 'task')
  })
  expect(inbox.status(d.repoId)).toMatchObject({
    applied: 1,
    lastSuccessAt: 100,
    taskId: 'task',
  })
  expect(inbox.replay(d.repoId, c.id, 'admin', 'review', 'op')).toBe(false)
})

test('replay is scoped, version checked and audited once, preserving lifetime attempts', () => {
  const { inbox, store, restart } = setup({ maxRecords: 1 })
  inbox.enqueue(d)
  const c = inbox.claim()!
  inbox.fail(c.id, c.lease, 'AUTH')
  expect(inbox.replay('456', c.id, 'admin', 'review', 'op')).toBe(false)
  expect(inbox.replay(d.repoId, c.id + 'e0', 'admin', 'review', 'op')).toBe(
    false,
  )
  expect(inbox.replay(d.repoId, c.id, 'admin', 'review', 'op', 0)).toBe(false)
  expect(inbox.replay(d.repoId, c.id, 'admin', 'review', 'op', 1)).toBe(true)
  expect(
    store
      .prepare('SELECT actor,reason,replay FROM github_delivery_actions')
      .all(),
  ).toEqual([{ actor: 'admin', reason: 'review', replay: 1 }])
  const next = restart()
  const second = next.claim()!
  expect(second).toMatchObject({ attempts: 2, roundAttempts: 1 })
  next.fail(second.id, second.lease, 'AUTH')
  expect(next.replay(d.repoId, c.id, 'admin', 'review', 'op', 1)).toBe(true)
  expect(next.replay(d.repoId, c.id, 'other', 'review', 'op')).toBe(false)
  expect(next.status(d.repoId).dead).toBe(1)
  expect(next.replay(d.repoId, c.id, 'admin', 'review', 'second')).toBe(false)
})

test('repository pages have stable cursors even when new deliveries arrive', () => {
  const { inbox } = setup()
  for (const delivery of ['one', 'two', 'three'])
    inbox.enqueue({ ...d, delivery })
  inbox.enqueue({ ...d, repoId: '456' })
  const first = inbox.list(d.repoId, 2)
  expect(first.items.map((i) => i.delivery)).toEqual(['three', 'two'])
  inbox.enqueue({ ...d, delivery: 'four' })
  const second = inbox.list(d.repoId, 2, first.nextCursor)
  expect(second.items.map((i) => i.delivery)).toEqual(['one'])
  expect(second.nextCursor).toBeUndefined()
  expect(inbox.status('456').pending).toBe(1)
  expect(() => inbox.list('456', -1)).toThrow()
})

test('a contended writer leaves the delivery unacknowledged and safe to redeliver', () => {
  const { path, inbox } = setup()
  const writer = new DatabaseSync(path)
  try {
    writer.exec('BEGIN IMMEDIATE')
    expect(() => inbox.enqueue(d)).toThrow(/locked/)
    expect(inbox.status(d.repoId).pending).toBe(0)
  } finally {
    writer.close()
  }
  expect(inbox.enqueue(d)).toBe('accepted')
})

test('a lowered attempt ceiling quarantines retries on next startup without dropping the previous error', () => {
  const { inbox, store } = setup()
  inbox.enqueue(d)
  const c = inbox.claim()!
  inbox.fail(c.id, c.lease, 'RATE_LIMIT', 200)
  const next = new GitHubInbox(store, { ...limits, maxAttempts: 1 }, () => 300)
  next.recover()
  expect(next.claim()).toBeUndefined()
  expect(next.status(d.repoId)).toMatchObject({
    dead: 1,
    lastErrorCode: 'RATE_LIMIT',
  })
})

test('shrinking the row ceiling keeps every previous page reachable', () => {
  const { inbox, store } = setup()
  for (const delivery of ['one', 'two', 'three'])
    inbox.enqueue({ ...d, delivery })
  const next = new GitHubInbox(store, { ...limits, maxRecords: 1 })
  const seen: string[] = []
  let cursor: string | undefined
  do {
    const page = next.list(d.repoId, 10, cursor)
    seen.push(...page.items.map((item) => item.delivery))
    cursor = page.nextCursor
  } while (cursor)
  expect(seen).toEqual(['three', 'two', 'one'])
})

test('failed writes roll back cleanup and an audit uses the shared encoded byte budget', () => {
  const { inbox, store, at } = setup({ maxBytes: 900 })
  inbox.enqueue(d)
  const c = inbox.claim()!
  inbox.fail(c.id, c.lease, 'https://example.test?secret')
  expect(inbox.status(d.repoId).lastErrorCode).toBe('GITHUB_ERROR')
  expect(inbox.replay(d.repoId, c.id, 'admin', '中'.repeat(200), 'op')).toBe(
    false,
  )
  expect(inbox.replay(d.repoId, c.id, 'admin', 'review', 'op')).toBe(true)
  const replayed = inbox.claim()!
  inbox.complete(replayed.id, replayed.lease, 'ignored')
  at(300)
  store
    .prepare(
      "CREATE TRIGGER block BEFORE INSERT ON github_deliveries BEGIN SELECT RAISE(ABORT, 'abort'); END",
    )
    .run()
  expect(() => inbox.enqueue({ ...d, delivery: 'two' })).toThrow('abort')
  expect(inbox.status(d.repoId).ignored).toBe(1)
  expect(
    store.prepare('SELECT count(*) AS n FROM github_delivery_actions').get()?.n,
  ).toBe(1)
  store.prepare('DROP TRIGGER block').run()
  expect(inbox.enqueue({ ...d, delivery: 'two' })).toBe('accepted')
  expect(
    store.prepare('SELECT count(*) AS n FROM github_delivery_actions').get()?.n,
  ).toBe(0)
})
