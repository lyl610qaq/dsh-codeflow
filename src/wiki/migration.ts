/** Checkpointed copy-only migration from the released split-root layout. */
import { opendir, lstat, copyFile, mkdir, stat } from 'node:fs/promises'
import { constants, createReadStream } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { ProjectCatalog, resolveProjectPath } from './layout.ts'
import type { SqliteStore } from '../sqlite-store.ts'
import { LylflowError } from '../error.ts'

const Run = z.object({
  id: z.string(),
  repo: z.string(),
  state: z.enum(['planned', 'copying', 'completed', 'blocked']),
  cursor: z.string(),
  count: z.number(),
  backup: z.string().optional(),
  error: z.string().optional(),
})
const Entry = z.object({
  source: z.string(),
  target: z.string(),
  digest: z.string(),
  bytes: z.number(),
})
async function hash(path: string) {
  const value = createHash('sha256')
  for await (const chunk of createReadStream(path)) value.update(chunk)
  return value.digest('hex')
}
async function* files(root: string, prefix = ''): AsyncGenerator<string> {
  let directory
  try {
    directory = await opendir(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for await (const entry of directory) {
    const relative = prefix + entry.name
    if (entry.isSymbolicLink())
      throw new LylflowError('PATH', 'Migration cannot copy links or junctions')
    if (entry.isDirectory())
      yield* files(join(root, entry.name), relative + '/')
    else if (entry.isFile()) yield relative
  }
}
export class Migration {
  constructor(
    readonly catalog: ProjectCatalog,
    readonly store: SqliteStore,
    readonly batchSize: number,
  ) {}
  status(id: string) {
    const run = this.store.get('wiki-migrations', id, Run)
    if (!run) throw new LylflowError('MIGRATION', 'Unknown migration')
    return run
  }
  async plan(repo: string, signal: AbortSignal) {
    const layout = await this.catalog.resolve(repo)
    if (layout.version !== 1)
      throw new LylflowError(
        'MIGRATION',
        'Project already uses the current layout',
      )
    const id = randomUUID()
    let count = 0
    const sources = [
      { base: layout.wiki, prefix: 'wiki/' },
      { base: layout.raw, prefix: 'raw/' },
    ]
    for (const { base, prefix } of sources) {
      await resolveProjectPath(layout, prefix === 'wiki/' ? 'wiki' : 'raw', '')
      for await (const path of files(base)) {
        signal.throwIfAborted()
        const source = join(base, path)
        this.store.put('migration-files:' + id, prefix + path, {
          source,
          target: prefix + path,
          digest: await hash(source),
          bytes: (await stat(source)).size,
        })
        count++
      }
    }
    for (const path of ['schema.md', 'purpose.md', 'index.md', 'log.md']) {
      const source = join(layout.root, path)
      try {
        const info = await lstat(source)
        if (info.isSymbolicLink() || !info.isFile())
          throw new LylflowError('PATH', 'Invalid migration source')
        this.store.put('migration-files:' + id, path, {
          source,
          target: path,
          digest: await hash(source),
          bytes: info.size,
        })
        count++
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    const run = { id, repo, state: 'planned' as const, cursor: '', count }
    this.store.put('wiki-migrations', id, run)
    this.store.put('migration-latest', repo, id)
    return run
  }
  async apply(id: string, signal: AbortSignal) {
    return this.catalog.runMigration(this.status(id).repo, () =>
      this.applyBatch(id, signal),
    )
  }
  private async applyBatch(id: string, signal: AbortSignal) {
    let run = this.status(id)
    if (run.state === 'completed') return run
    const layout = await this.catalog.resolve(run.repo)
    if (layout.version !== 1)
      throw new LylflowError(
        'MIGRATION_CONFLICT',
        'Another migration already activated this project',
      )
    const root = join(this.catalog.wikiRoot, 'projects', 'repo-' + run.repo)
    const targetLayout = {
      ...layout,
      root,
      wiki: join(root, 'wiki'),
      raw: join(root, 'raw'),
      version: 2 as const,
    }
    try {
      if (!run.backup) {
        const backup = join(
          this.catalog.dataRoot,
          'backups',
          id,
          'lylflow.sqlite',
        )
        await this.store.backup(backup)
        let backupCursor = ''
        for (;;) {
          const entries = this.store.page(
            'migration-files:' + id,
            backupCursor,
            this.batchSize,
            this.store.maxRecordBytes * this.batchSize,
          )
          if (!entries.length) break
          for (const row of entries) {
            signal.throwIfAborted()
            const entry = Entry.parse(row.value)
            if ((await hash(entry.source)) !== entry.digest)
              throw new LylflowError(
                'MIGRATION_CONFLICT',
                'Source changed before backup',
              )
            const target = await resolveProjectPath(
              { ...targetLayout, root: join(dirname(backup), 'files') },
              'root',
              entry.target,
            )
            await mkdir(dirname(target), { recursive: true })
            try {
              await copyFile(entry.source, target, constants.COPYFILE_EXCL)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
                throw error
            }
            if ((await hash(target)) !== entry.digest)
              throw new LylflowError(
                'MIGRATION_CONFLICT',
                'Backup content differs from the migration plan',
              )
            backupCursor = row.id
          }
        }
        run = { ...run, backup, state: 'copying' }
        this.store.put('wiki-migrations', id, run)
        this.store.put('layouts', run.repo, { version: 1, migrating: true })
      }
      const rows = this.store.page(
        'migration-files:' + id,
        run.cursor,
        this.batchSize,
        this.store.maxRecordBytes * this.batchSize,
      )
      for (const row of rows) {
        signal.throwIfAborted()
        const entry = Entry.parse(row.value)
        if ((await hash(entry.source)) !== entry.digest)
          throw new LylflowError(
            'MIGRATION_CONFLICT',
            'Source changed after migration planning',
          )
        const target = await resolveProjectPath(
          targetLayout,
          'root',
          entry.target,
        )
        await mkdir(dirname(target), { recursive: true })
        try {
          await copyFile(entry.source, target, constants.COPYFILE_EXCL)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        if ((await hash(target)) !== entry.digest)
          throw new LylflowError(
            'MIGRATION_CONFLICT',
            'Destination differs. Preserve it and resolve the conflict.',
          )
        run = { ...run, cursor: row.id, state: 'copying' }
        this.store.put('wiki-migrations', id, run)
      }
      if (
        rows.length < this.batchSize ||
        !this.store.page(
          'migration-files:' + id,
          run.cursor,
          1,
          this.store.maxRecordBytes,
        ).length
      ) {
        let sourceCount = 0
        for (const [area, prefix] of [
          ['wiki', 'wiki/'],
          ['raw', 'raw/'],
        ] as const) {
          const base = await resolveProjectPath(layout, area, '')
          for await (const path of files(base)) {
            signal.throwIfAborted()
            if (!this.store.get('migration-files:' + id, prefix + path, Entry))
              throw new LylflowError(
                'MIGRATION_CONFLICT',
                'A source file was added after planning. Create a new migration plan.',
              )
            sourceCount++
          }
        }
        for (const path of ['schema.md', 'purpose.md', 'index.md', 'log.md']) {
          try {
            await lstat(await resolveProjectPath(layout, 'root', path))
            if (!this.store.get('migration-files:' + id, path, Entry))
              throw new LylflowError(
                'MIGRATION_CONFLICT',
                'A project file was added after planning',
              )
            sourceCount++
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
        }
        if (sourceCount !== run.count)
          throw new LylflowError(
            'MIGRATION_CONFLICT',
            'Source file count changed after planning',
          )
        let cursor = ''
        for (;;) {
          const page = this.store.page(
            'migration-files:' + id,
            cursor,
            this.batchSize,
            this.store.maxRecordBytes * this.batchSize,
          )
          if (!page.length) break
          for (const row of page) {
            signal.throwIfAborted()
            const entry = Entry.parse(row.value)
            const target = await resolveProjectPath(
              targetLayout,
              'root',
              entry.target,
            )
            if (
              (await hash(entry.source)) !== entry.digest ||
              (await hash(target)) !== entry.digest
            )
              throw new LylflowError(
                'MIGRATION_CONFLICT',
                'Files changed before migration completion',
              )
            cursor = row.id
          }
        }
        run = { ...run, state: 'completed' }
        this.store.transaction(() => {
          this.store.put('layouts', run.repo, { version: 2, migrating: false })
          this.store.put('wiki-migrations', id, run)
        })
      }
      return run
    } catch (error) {
      if (signal.aborted) throw error
      run = {
        ...run,
        state: 'blocked',
        error: error instanceof Error ? error.message : String(error),
      }
      this.store.put('wiki-migrations', id, run)
      throw error
    }
  }
}
