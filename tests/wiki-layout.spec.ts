import { mkdtemp, rm, mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { ProjectCatalog, resolveProjectPath } from '../src/wiki/layout.ts'

test('new and legacy projects use separate layouts and reject links', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-layout-'))
  const store = new SqliteStore(':memory:')
  try {
    await mkdir(join(root, 'wiki/wiki/projects/repo-44'), { recursive: true })
    const catalog = new ProjectCatalog(
      join(root, 'data'),
      join(root, 'wiki'),
      store,
    )
    expect((await catalog.resolve('44')).version).toBe(1)
    const fresh = await catalog.resolve('45')
    expect(fresh.version).toBe(2)
    expect(await resolveProjectPath(fresh, 'wiki', 'sources/readme.md')).toBe(
      join(root, 'wiki/projects/repo-45/wiki/sources/readme.md'),
    )
    await expect(
      resolveProjectPath(fresh, 'wiki', '../other'),
    ).rejects.toThrow()
    await mkdir(join(fresh.root, 'wiki'), { recursive: true })
    await symlink(root, join(fresh.root, 'wiki/link'), 'junction')
    await expect(
      resolveProjectPath(fresh, 'wiki', 'link/escape.md'),
    ).rejects.toThrow()
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
