/** Copy-only migration checkpoints backup, copying and verification separately. */
import {
  opendir,
  lstat,
  mkdir,
  stat,
  open,
  link,
  unlink,
} from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { ProjectCatalog, resolveProjectPath } from './layout.ts'
import type { ProjectLayout } from './layout.ts'
import type { SqliteStore } from '../sqlite-store.ts'
import { LylflowError } from '../error.ts'

const Run = z.object({
  id: z.string(),
  repo: z.string(),
  state: z.enum(['planning', 'planned', 'copying', 'completed', 'blocked']),
  cursor: z.string(),
  count: z.number(),
  backup: z.string().optional(),
  error: z.string().optional(),
  phase: z.enum(['backup', 'copy', 'verify']).optional(),
  backupCursor: z.string().default(''),
  verifyCursor: z.string().default(''),
})
const Entry = z.object({
  source: z.string(),
  target: z.string(),
  digest: z.string(),
  bytes: z.number(),
})
const Verified = z.object({
  sourceMtime: z.number(),
  targetMtime: z.number(),
  bytes: z.number(),
})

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
    readonly byteBudget = 1048576,
  ) {}
  status(id: string) {
    const run = this.store.get('wiki-migrations', id, Run)
    if (!run) throw new LylflowError('MIGRATION', 'Unknown migration')
    return run
  }
  private async hash(path: string, signal: AbortSignal) {
    const value = createHash('sha256')
    for await (const chunk of createReadStream(path, {
      signal,
      highWaterMark: Math.min(65536, this.byteBudget),
    })) {
      signal.throwIfAborted()
      value.update(chunk)
      await setImmediate(undefined, { signal })
    }
    return value.digest('hex')
  }
  private async copy(
    source: string,
    target: string,
    hash: string,
    signal: AbortSignal,
  ) {
    await mkdir(dirname(target), { recursive: true })
    const temporary = target + '.' + randomUUID() + '.tmp'
    try {
      await pipeline(
        createReadStream(source, {
          highWaterMark: Math.min(65536, this.byteBudget),
        }),
        createWriteStream(temporary, { flags: 'wx' }),
        { signal },
      )
      if ((await this.hash(temporary, signal)) !== hash)
        throw new LylflowError(
          'MIGRATION_CONFLICT',
          'Source changed while copying',
        )
      const file = await open(temporary, 'r+')
      try {
        await file.sync()
      } finally {
        await file.close()
      }
      signal.throwIfAborted()
      try {
        await link(temporary, target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      if ((await this.hash(target, signal)) !== hash)
        throw new LylflowError(
          'MIGRATION_CONFLICT',
          'Destination differs. Preserve it and resolve the conflict.',
        )
    } finally {
      try {
        await unlink(temporary)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  private batch(id: string, cursor: string) {
    const result = []
    let bytes = 0
    for (const row of this.store.page(
      'migration-files:' + id,
      cursor,
      this.batchSize,
      this.store.maxRecordBytes,
    )) {
      const entry = Entry.parse(row.value)
      // An oversized file streams alone with bounded buffers; other files wait.
      if (result.length && bytes + entry.bytes > this.byteBudget) break
      bytes += entry.bytes
      result.push({ id: row.id, entry })
    }
    return result
  }
  async plan(repo: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const layout = await this.catalog.resolve(repo)
    if (layout.version !== 1)
      throw new LylflowError(
        'MIGRATION',
        'Project already uses the current layout',
      )
    const id = randomUUID()
    signal.throwIfAborted()
    let run = Run.parse({ id, repo, state: 'planning', cursor: '', count: 0 })
    this.store.put('wiki-migrations', id, run)
    const record = (key: string, entry: z.infer<typeof Entry>) => {
      const checkpoint = { ...run, count: run.count + 1 }
      this.store.transaction(() => {
        this.store.put('migration-files:' + id, key, entry)
        this.store.put('wiki-migrations', id, checkpoint)
      })
      run = checkpoint
    }
    try {
      for (const [area, prefix] of [
        ['wiki', 'wiki/'],
        ['raw', 'raw/'],
      ] as const) {
        const base = await resolveProjectPath(layout, area, '')
        for await (const path of files(base)) {
          signal.throwIfAborted()
          const source = await resolveProjectPath(layout, area, path)
          const hash = await this.hash(source, signal)
          signal.throwIfAborted()
          record(prefix + path, {
            source,
            target: prefix + path,
            digest: hash,
            bytes: (await stat(source)).size,
          })
        }
      }
      for (const path of ['schema.md', 'purpose.md', 'index.md', 'log.md']) {
        const source = await resolveProjectPath(layout, 'root', path)
        try {
          const info = await lstat(source)
          if (!info.isFile())
            throw new LylflowError('PATH', 'Invalid migration source')
          const hash = await this.hash(source, signal)
          signal.throwIfAborted()
          record(path, {
            source,
            target: path,
            digest: hash,
            bytes: info.size,
          })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      signal.throwIfAborted()
      run = { ...run, state: 'planned' }
      this.store.transaction(() => {
        this.store.put('wiki-migrations', id, run)
        this.store.put('migration-latest', repo, id)
      })
      return run
    } catch (error) {
      this.store.put('wiki-migrations', id, {
        ...run,
        state: 'blocked',
        error: signal.aborted
          ? 'Migration planning was cancelled. Create a new plan before applying.'
          : error instanceof Error
            ? error.message
            : String(error),
      })
      if (signal.aborted) throw error
      throw new LylflowError(
        'MIGRATION_PLAN',
        'Migration planning stopped. Inspect /wiki-migrate-status ' +
          id +
          ' before creating a new plan.',
        { cause: error },
      )
    }
  }
  async apply(id: string, signal: AbortSignal) {
    return this.catalog.runMigration(this.status(id).repo, () =>
      this.applyBatch(id, signal),
    )
  }
  private async sourcePath(
    layout: ProjectLayout,
    entry: z.infer<typeof Entry>,
  ) {
    if (entry.target.startsWith('wiki/'))
      return resolveProjectPath(layout, 'wiki', entry.target.slice(5))
    if (entry.target.startsWith('raw/'))
      return resolveProjectPath(layout, 'raw', entry.target.slice(4))
    return resolveProjectPath(layout, 'root', entry.target)
  }
  private async applyBatch(id: string, signal: AbortSignal) {
    let run = this.status(id)
    if (run.state === 'completed') return run
    if (this.store.get('migration-latest', run.repo, z.string()) !== id)
      throw new LylflowError('MIGRATION', 'Use the latest migration plan')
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
        signal.throwIfAborted()
        run = { ...run, backup, phase: 'backup', state: 'copying' }
        this.store.put('wiki-migrations', id, run)
        this.store.put('layouts', run.repo, { version: 1, migrating: true })
      }
      const phase = run.phase ?? 'copy'
      const cursor =
        phase === 'backup'
          ? run.backupCursor
          : phase === 'verify'
            ? run.verifyCursor
            : run.cursor
      for (const { id: key, entry } of this.batch(id, cursor)) {
        signal.throwIfAborted()
        const source = await this.sourcePath(layout, entry)
        const target = await resolveProjectPath(
          phase === 'backup'
            ? { ...targetLayout, root: join(dirname(run.backup!), 'files') }
            : targetLayout,
          'root',
          entry.target,
        )
        if ((await this.hash(source, signal)) !== entry.digest)
          throw new LylflowError(
            'MIGRATION_CONFLICT',
            'Source changed after migration planning',
          )
        if (phase !== 'verify')
          await this.copy(source, target, entry.digest, signal)
        else {
          if ((await this.hash(target, signal)) !== entry.digest)
            throw new LylflowError(
              'MIGRATION_CONFLICT',
              'Files changed before migration completion',
            )
          const sourceInfo = await stat(source),
            targetInfo = await stat(target)
          this.store.put('migration-verified:' + id, key, {
            sourceMtime: sourceInfo.mtimeMs,
            targetMtime: targetInfo.mtimeMs,
            bytes: sourceInfo.size,
          })
        }
        signal.throwIfAborted()
        run = {
          ...run,
          state: 'copying',
          ...(phase === 'backup'
            ? { backupCursor: key }
            : phase === 'verify'
              ? { verifyCursor: key }
              : { cursor: key }),
        }
        this.store.put('wiki-migrations', id, run)
      }
      const after =
        phase === 'backup'
          ? run.backupCursor
          : phase === 'verify'
            ? run.verifyCursor
            : run.cursor
      if (
        !this.store.page(
          'migration-files:' + id,
          after,
          1,
          this.store.maxRecordBytes,
        ).length
      ) {
        if (phase !== 'verify')
          run = { ...run, phase: phase === 'backup' ? 'copy' : 'verify' }
        else {
          await this.activate(run, layout, targetLayout, signal)
          run = { ...run, state: 'completed' }
          this.store.transaction(() => {
            this.store.put('layouts', run.repo, {
              version: 2,
              migrating: false,
            })
            this.store.put('wiki-migrations', id, run)
          })
        }
        this.store.put('wiki-migrations', id, run)
      }
      return run
    } catch (error) {
      if (signal.aborted) throw error
      this.store.put('wiki-migrations', id, {
        ...run,
        state: 'blocked',
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }
  private async activate(
    run: z.infer<typeof Run>,
    layout: ProjectLayout,
    targetLayout: ProjectLayout,
    signal: AbortSignal,
  ) {
    let count = 0
    for (const [area, prefix] of [
      ['wiki', 'wiki/'],
      ['raw', 'raw/'],
    ] as const) {
      for await (const path of files(
        await resolveProjectPath(layout, area, ''),
      )) {
        signal.throwIfAborted()
        if (!this.store.get('migration-files:' + run.id, prefix + path, Entry))
          throw new LylflowError(
            'MIGRATION_CONFLICT',
            'A source file was added after planning',
          )
        if (++count % this.batchSize === 0)
          await setImmediate(undefined, { signal })
      }
    }
    for (const path of ['schema.md', 'purpose.md', 'index.md', 'log.md']) {
      try {
        await lstat(await resolveProjectPath(layout, 'root', path))
        if (!this.store.get('migration-files:' + run.id, path, Entry))
          throw new LylflowError(
            'MIGRATION_CONFLICT',
            'A project file was added after planning',
          )
        count++
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    if (count !== run.count)
      throw new LylflowError(
        'MIGRATION_CONFLICT',
        'Source file count changed after planning',
      )
    let cursor = ''
    for (;;) {
      const rows = this.store.page(
        'migration-files:' + run.id,
        cursor,
        this.batchSize,
        this.store.maxRecordBytes,
      )
      if (!rows.length) break
      for (const row of rows) {
        const entry = Entry.parse(row.value)
        const checked = this.store.get(
          'migration-verified:' + run.id,
          row.id,
          Verified,
        )
        const source = await stat(await this.sourcePath(layout, entry)),
          target = await stat(
            await resolveProjectPath(targetLayout, 'root', entry.target),
          )
        if (
          !checked ||
          source.mtimeMs !== checked.sourceMtime ||
          target.mtimeMs !== checked.targetMtime ||
          source.size !== checked.bytes ||
          target.size !== checked.bytes
        )
          throw new LylflowError(
            'MIGRATION_CONFLICT',
            'File changed after its verification checkpoint',
          )
        cursor = row.id
      }
      await setImmediate(undefined, { signal })
    }
    cursor = ''
    for (;;) {
      const rows = this.store.page(
        'pages:' + run.repo,
        cursor,
        this.batchSize,
        this.store.maxRecordBytes,
      )
      if (!rows.length) break
      for (const row of rows) {
        const page = z
          .object({
            digest: z.string(),
            generation: z.number().default(0),
            pending: z.boolean().optional(),
          })
          .parse(row.value)
        if (!page.pending && !row.id.includes('/rules/'))
          this.store.put('wiki-index', row.id, {
            repo: run.repo,
            id: row.id,
            digest: page.digest,
            generation: page.generation,
          })
        cursor = row.id
      }
      await setImmediate(undefined, { signal })
    }
  }
}
