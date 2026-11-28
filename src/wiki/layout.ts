/** Stable repository layouts and link-free project path resolution. */
import { lstat } from 'node:fs/promises'
import { resolve, join, relative, isAbsolute, sep } from 'node:path'
import { z } from 'zod'
import { LylflowError } from '../error.ts'
import type { SqliteStore } from '../sqlite-store.ts'

export interface ProjectLayout {
  repoId: string
  version: 1 | 2
  migrating: boolean
  root: string
  wiki: string
  raw: string
}
const LayoutRecord = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  migrating: z.boolean(),
})

async function exists(path: string) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export class ProjectCatalog {
  private readonly migrations = new Set<string>()
  constructor(
    readonly dataRoot: string,
    readonly wikiRoot: string,
    readonly store: SqliteStore,
  ) {}
  /** Hold one migration batch per project across all Migration instances. */
  async runMigration<T>(repo: string, operation: () => Promise<T>): Promise<T> {
    if (this.migrations.has(repo))
      throw new LylflowError(
        'BUSY',
        'A migration batch is already active for this project',
      )
    this.migrations.add(repo)
    try {
      return await operation()
    } finally {
      this.migrations.delete(repo)
    }
  }
  async resolve(repoId: string): Promise<ProjectLayout> {
    if (!/^\d+$/.test(repoId))
      throw new LylflowError('PROJECT', 'Invalid repository ID')
    const key = 'repo-' + repoId
    const oldWiki = resolve(this.wikiRoot, 'wiki/projects', key)
    const oldRoot = resolve(this.dataRoot, 'projects', key)
    let record = this.store.get('layouts', repoId, LayoutRecord)
    if (!record) {
      record = {
        version: (await exists(oldWiki)) || (await exists(oldRoot)) ? 1 : 2,
        migrating: false,
      }
      this.store.put('layouts', repoId, record)
    }
    const root =
      record.version === 1 ? oldRoot : resolve(this.wikiRoot, 'projects', key)
    return {
      repoId,
      ...record,
      root,
      wiki: record.version === 1 ? oldWiki : join(root, 'wiki'),
      raw: join(root, 'raw'),
    }
  }
  async writable(repoId: string): Promise<ProjectLayout> {
    const layout = await this.resolve(repoId)
    if (layout.version === 1 || layout.migrating)
      throw new LylflowError(
        'WIKI_MIGRATION_REQUIRED',
        'Run /wiki-migrate for this project before writing',
      )
    return layout
  }
}

/** Resolve only lexical children whose existing parents contain no symbolic links. */
export async function resolveProjectPath(
  layout: ProjectLayout,
  area: 'wiki' | 'raw' | 'root',
  path: string,
): Promise<string> {
  if (
    isAbsolute(path) ||
    /[\\:%\x00]/.test(path) ||
    (path &&
      path.split('/').some((part) => part === '..' || part === '.' || !part))
  )
    throw new LylflowError('PATH', 'Invalid project-relative path')
  const base = area === 'root' ? layout.root : layout[area]
  const target = resolve(base, path)
  const suffix = relative(base, target)
  if (suffix === '..' || suffix.startsWith('..' + sep) || isAbsolute(suffix))
    throw new LylflowError('PATH', 'Path leaves project')
  const absolute = resolve(target)
  // Check every existing component, including the project root and junction parents.
  let current = absolute
  for (;;) {
    try {
      const info = await lstat(current)
      if (info.isSymbolicLink())
        throw new LylflowError(
          'PATH',
          'Project paths cannot traverse links or junctions',
        )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const parent = resolve(current, '..')
    if (parent === current) break
    current = parent
  }
  return target
}
