import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { ProjectCatalog } from '../src/wiki/layout.ts'
import { Migration } from '../src/wiki/migration.ts'

test('migration plans without moving data and resumes copies without overwriting edits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-migration-'))
  const data = join(root, 'data'),
    wiki = join(root, 'knowledge')
  await mkdir(join(wiki, 'wiki/projects/repo-44/sources'), { recursive: true })
  await writeFile(join(wiki, 'wiki/projects/repo-44/sources/a.md'), '# A\n')
  const store = new SqliteStore(join(data, 'state.sqlite'))
  try {
    const catalog = new ProjectCatalog(data, wiki, store)
    const migration = new Migration(catalog, store, 1)
    const run = await migration.plan('44', new AbortController().signal)
    expect((await catalog.resolve('44')).version).toBe(1)
    await expect(
      readFile(join(wiki, 'projects/repo-44/wiki/sources/a.md')),
    ).rejects.toThrow()
    await migration.apply(run.id, new AbortController().signal)
    expect((await catalog.resolve('44')).version).toBe(2)
    expect(
      await readFile(join(wiki, 'projects/repo-44/wiki/sources/a.md'), 'utf8'),
    ).toBe('# A\n')
    expect(
      await readFile(join(wiki, 'wiki/projects/repo-44/sources/a.md'), 'utf8'),
    ).toBe('# A\n')
    await migration.apply(run.id, new AbortController().signal)
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('migration refuses a new source added after planning and keeps v1 active', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-migration-change-'))
  const data = join(root, 'data'),
    wiki = join(root, 'knowledge')
  const sources = join(wiki, 'wiki/projects/repo-44/sources')
  await mkdir(sources, { recursive: true })
  await writeFile(join(sources, 'a.md'), '# A\n')
  const store = new SqliteStore(join(data, 'state.sqlite'))
  try {
    const catalog = new ProjectCatalog(data, wiki, store)
    const migration = new Migration(catalog, store, 1)
    const run = await migration.plan('44', new AbortController().signal)
    await writeFile(join(sources, 'b.md'), '# B\n')
    await expect(
      migration.apply(run.id, new AbortController().signal),
    ).rejects.toThrow()
    expect((await catalog.resolve('44')).version).toBe(1)
    expect(await readFile(join(sources, 'b.md'), 'utf8')).toBe('# B\n')
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
