import { expect, test } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteStore } from '../src/sqlite-store.ts'
test('history is read by a bounded keyset page after reopen', () => {
  const root = mkdtempSync(join(tmpdir(), 'lylflow-cold-'))
  try {
    const path = join(root, 'state.sqlite')
    let store = new SqliteStore(path, 4096)
    for (let n = 0; n < 1000; n++)
      store.put('history', String(n).padStart(5, '0'), {
        body: 'x'.repeat(2000),
      })
    store.close()
    store = new SqliteStore(path, 4096)
    const rows = store.page('history', '', 10, 8192)
    expect(rows).toHaveLength(4)
    expect(store.page('history', rows.at(-1)!.id, 10, 8192)[0]?.id).toBe(
      '00004',
    )
    store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
