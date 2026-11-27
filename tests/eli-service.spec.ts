import { expect, test } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteStore } from '../src/sqlite-store.ts'
import { Wiki } from '../src/wiki/eli.ts'
import { eliService } from '../src/wiki/eli-service.ts'
test('Eli views expose contents and deletion removes the page from retrieval', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-views-'))
  const store = new SqliteStore(':memory:')
  try {
    const wiki = new Wiki(root, store, {
      maxBytes: 4096,
      pageSize: 4,
      exclusive: true,
    })
    const service = eliService(wiki, ['44'], 10)
    const id = 'projects/repo-44/sources/a'
    await service.write(id, 'A', 'hello')
    expect((await service.read(id))?.content).toContain('hello')
    expect((await service.tree()).children[0]?.name).toBe('projects')
    expect(await service.remove(id)).toBe(true)
    expect(await service.read(id)).toBeNull()
    expect(await service.list()).toEqual([])
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
