import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
test('backs up v2 before upgrading once to v4', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-schema-v3-'))
  const path = join(root, 'state.sqlite')
  try {
    let store = new SqliteStore(path)
    store.close()
    let raw = new DatabaseSync(path)
    raw.exec('PRAGMA user_version=2')
    raw.close()
    store = new SqliteStore(path)
    store.close()
    raw = new DatabaseSync(path)
    const version = raw.prepare('PRAGMA user_version').get()?.user_version
    raw.close()
    expect(version).toBe(4)
    raw = new DatabaseSync(path + '.v2-backup.sqlite', { readOnly: true })
    expect(raw.prepare('PRAGMA user_version').get()?.user_version).toBe(2)
    raw.close()
    store = new SqliteStore(path)
    store.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('keeps a consistent v1 backup before upgrading and rejects future schemas', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-schema-'))
  const path = join(root, 'state.sqlite')
  try {
    let store = new SqliteStore(path)
    store.put('example', 'one', { value: 1 })
    store.close()
    let raw = new DatabaseSync(path)
    raw.exec('PRAGMA user_version=1')
    raw.close()
    store = new SqliteStore(path)
    expect(
      store.get('example', 'one', { parse: (v: unknown) => v } as never),
    ).toEqual({ value: 1 })
    store.close()
    raw = new DatabaseSync(path + '.v1-backup.sqlite', { readOnly: true })
    expect(raw.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
    raw.close()
    raw = new DatabaseSync(path)
    raw.exec('PRAGMA user_version=99')
    raw.close()
    expect(() => new SqliteStore(path)).toThrow('newer plugin')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
