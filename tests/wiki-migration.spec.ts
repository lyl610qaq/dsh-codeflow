import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { ProjectCatalog } from '../src/wiki/layout.ts'
import { Migration } from '../src/wiki/migration.ts'

test('interrupted planning retains an owning run and accurate manifest checkpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-migration-plan-owner-'))
  const data = join(root, 'data'),
    wiki = join(root, 'wiki')
  const sources = join(wiki, 'wiki/projects/repo-44/sources')
  await mkdir(sources, { recursive: true })
  await writeFile(join(sources, 'a.md'), '# A\n')
  await writeFile(join(sources, 'b.md'), '# B\n')
  const store = new SqliteStore(join(data, 'state.sqlite'))
  const controller = new AbortController()
  const put = store.put.bind(store)
  store.put = (collection, id, value) => {
    put(collection, id, value)
    if (collection.startsWith('migration-files:')) controller.abort()
  }
  try {
    const migration = new Migration(
      new ProjectCatalog(data, wiki, store),
      store,
      1,
      16,
    )
    await expect(migration.plan('44', controller.signal)).rejects.toMatchObject(
      { name: 'AbortError' },
    )
    const runs = store.page('wiki-migrations', '', 2, store.maxRecordBytes)
    expect(runs).toHaveLength(1)
    const run = migration.status(runs[0]!.id)
    expect(run.state).toBe('blocked')
    expect(run.count).toBe(1)
    expect(store.count('migration-files:' + run.id)).toBe(1)
    expect(store.count('migration-latest')).toBe(0)
  } finally {
    store.put = put
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

async function complete(migration: Migration, id: string) {
  for (let n = 0; n < 100; n++) {
    const run = await migration.apply(id, new AbortController().signal)
    if (run.state === 'completed') return run
  }
  throw Error('Migration did not complete its batches')
}

test.each(['source', 'target'])(
  'migration preserves a changed %s and does not activate v2',
  async (changed) => {
    const root = await mkdtemp(join(tmpdir(), 'lylflow-migration-preserve-'))
    const data = join(root, 'data'),
      wiki = join(root, 'wiki')
    const source = join(wiki, 'wiki/projects/repo-44/sources/a.md')
    await mkdir(join(source, '..'), { recursive: true })
    await writeFile(source, '# Original\n')
    const store = new SqliteStore(join(data, 'state.sqlite'))
    try {
      const catalog = new ProjectCatalog(data, wiki, store)
      const migration = new Migration(catalog, store, 1, 16)
      const run = await migration.plan('44', new AbortController().signal)
      const path =
        changed === 'source'
          ? source
          : join(wiki, 'projects/repo-44/wiki/sources/a.md')
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, '# Human edit\n')
      await expect(complete(migration, run.id)).rejects.toThrow()
      expect(await readFile(path, 'utf8')).toBe('# Human edit\n')
      expect((await catalog.resolve('44')).version).toBe(1)
    } finally {
      store.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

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
    await complete(migration, run.id)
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

test('migration yields a durable batch when its byte budget is exhausted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-migration-budget-'))
  const data = join(root, 'data'),
    wiki = join(root, 'knowledge')
  const sources = join(wiki, 'wiki/projects/repo-44/sources')
  await mkdir(sources, { recursive: true })
  await writeFile(join(sources, 'a.md'), '# A\n\na\n')
  await writeFile(join(sources, 'b.md'), '# B\n\nb\n')
  const store = new SqliteStore(join(data, 'state.sqlite'))
  try {
    const catalog = new ProjectCatalog(data, wiki, store)
    const migration = new Migration(catalog, store, 128, 8)
    const run = await migration.plan('44', new AbortController().signal)
    const first = await migration.apply(run.id, new AbortController().signal)
    expect(first.state).not.toBe('completed')
    expect((await catalog.resolve('44')).version).toBe(1)
    let result = first
    for (let n = 0; n < 20 && result.state !== 'completed'; n++)
      result = await migration.apply(run.id, new AbortController().signal)
    expect(result.state).toBe('completed')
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
    await expect(complete(migration, run.id)).rejects.toThrow()
    expect((await catalog.resolve('44')).version).toBe(1)
    expect(await readFile(join(sources, 'b.md'), 'utf8')).toBe('# B\n')
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
