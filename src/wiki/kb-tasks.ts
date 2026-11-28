/** Wiki requests register durable tasks in the delivery runner's existing capacity pool. */
import { z } from 'zod'
import { digest } from '../ids.ts'
import type { SqliteStore } from '../sqlite-store.ts'
import type { Config } from '../config.ts'
import { LylflowError } from '../error.ts'

export const WikiSource = z.object({
  kind: z.enum(['upload', 'feedback']),
  rawPath: z.string(),
  sourceDigest: z.string(),
  pageId: z.string().optional(),
  expectedDigest: z.string().optional(),
})
export class WikiTasks {
  constructor(
    readonly store: SqliteStore,
    readonly config: Config,
  ) {}
  submit(
    repo: string,
    operationId: string,
    source: z.infer<typeof WikiSource>,
  ) {
    const target = this.config.repositories.find(
      (value) => value.repoId === repo,
    )
    if (!target) throw new LylflowError('PROJECT', 'Project is not configured')
    const id = digest(JSON.stringify(['wiki', repo, operationId]))
    const inputDigest = digest(JSON.stringify(source))
    return this.store.transaction(() => {
      const existing = this.store.task(id)
      if (existing) {
        if (existing.evidence.sourceInputDigest !== inputDigest)
          throw new LylflowError(
            'STALE',
            'Operation ID has different task input',
          )
        return id
      }
      if (this.store.activeWikiTasks() >= this.config.wikiLimits.queuedJobs)
        throw new LylflowError('LIMIT', 'Wiki task queue is full')
      this.store.put('tasks', id, {
        id,
        target,
        input: {
          sourceProjectId: target.projectId,
          externalRequirementId: id,
          revision: source.sourceDigest,
          deliveryKey: id,
          title:
            source.kind === 'upload'
              ? 'Compile uploaded source'
              : 'Review page feedback',
          body: source.rawPath,
          sourceUrl: 'https://github.com/' + target.repository,
        },
        state: 'writing_wiki',
        revision: 0,
        attempts: 0,
        nextAt: 0,
        evidence: {
          wikiSource: WikiSource.parse(source),
          sourceInputDigest: inputDigest,
        },
      })
      return id
    })
  }
}
