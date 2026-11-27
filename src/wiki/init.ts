/** Atomic import registration shares the durable task runner. */
import { randomUUID } from 'node:crypto'
import type { SqliteStore } from '../sqlite-store.ts'
import type { Route } from '../store.ts'
export async function startImport(
  store: SqliteStore,
  repoId: string,
  target?: Route,
): Promise<string> {
  return store.transaction(() => {
    const active = store.activeImport(repoId)
    if (active) return active
    const id = store.registerImport(repoId, randomUUID())
    if (target)
      store.put('tasks', id, {
        id,
        target,
        input: {
          sourceProjectId: target.projectId,
          externalRequirementId: id,
          revision: 'initial',
          deliveryKey: id,
          title: 'Initialize Wiki',
          body: 'Import repository documentation',
          sourceUrl: 'https://github.com/' + target.repository,
        },
        state: 'writing_wiki',
        revision: 0,
        attempts: 0,
        evidence: { wikiInit: true },
        nextAt: 0,
      })
    return id
  })
}
