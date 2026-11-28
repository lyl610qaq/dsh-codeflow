import { test, expect } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SqliteStore } from '../src/sqlite-store.ts'
import { Wiki } from '../src/wiki/provider.ts'
test('stale writes preserve an editor save and independent edits use conflict candidates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-wiki-'))
  const store = new SqliteStore(':memory:')
  try {
    const wiki = new Wiki(root, store, {
      maxBytes: 4096,
      pageSize: 8,
      exclusive: true,
    })
    const page = await wiki.writeIfRevision(
      'projects/repo-44/sources/readme',
      undefined,
      'Title',
      'original',
    )
    expect(page.kind).toBe('written')
    if (page.kind !== 'written') throw Error('missing page')
    await wiki.writeIfRevision(page.id, page.digest, 'Title', 'human edit')
    const late = await wiki.writeIfRevision(
      page.id,
      page.digest,
      'Title',
      'automatic replacement',
    )
    expect(late.kind).toBe('conflict')
    expect((await wiki.read(page.id))?.body).toBe('human edit')
    expect(() => wiki.listPage('45', '', 8)).not.toThrow()
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
