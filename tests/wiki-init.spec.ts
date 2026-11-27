import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { startImport } from '../src/wiki/init.ts'
test('concurrent starts share a durable repository import', async () => {
  const store = new SqliteStore(':memory:')
  const [a, b] = await Promise.all([
    startImport(store, '44'),
    startImport(store, '44'),
  ])
  expect(a).toBe(b)
  expect(store.activeImport('44')).toBe(a)
  store.close()
})
