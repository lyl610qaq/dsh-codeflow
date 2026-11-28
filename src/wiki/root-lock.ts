/** Process-owned SQLite locks cover both roots, including crash recovery. */
import { DatabaseSync } from 'node:sqlite'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { LylflowError } from '../error.ts'

/** Acquire all distinct roots before opening the business database. */
export async function acquireRootLocks(
  roots: { dataRoot: string; wikiRoot: string },
  signal: AbortSignal,
) {
  const paths = new Set<string>()
  const canonical: string[] = []
  for (const path of [roots.dataRoot, roots.wikiRoot]) {
    signal.throwIfAborted()
    await mkdir(path, { recursive: true })
    const resolved = await realpath(path)
    canonical.push(resolved)
    paths.add(resolved)
  }
  const connections: DatabaseSync[] = []
  function close() {
    const errors: unknown[] = []
    for (const db of connections.splice(0).reverse()) {
      try {
        db.close()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length)
      throw new AggregateError(errors, 'Root lock release failed')
  }
  try {
    for (const path of [...paths].sort()) {
      signal.throwIfAborted()
      const db = new DatabaseSync(join(path, '.lylflow-lock.sqlite'))
      connections.push(db)
      db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
    }
    return {
      dataRoot: canonical[0]!,
      wikiRoot: canonical[1]!,
      close: async () => close(),
    }
  } catch (error) {
    close()
    throw new LylflowError(
      'ROOT_BUSY',
      'Cannot acquire Wiki roots. Stop the other Host or check directory access.',
      { cause: error },
    )
  }
}
