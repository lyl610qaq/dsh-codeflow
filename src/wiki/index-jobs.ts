/** Durable indexing retries only the current page generation. */
import { z } from 'zod'
import type { SqliteStore } from '../sqlite-store.ts'
import { canIndexRevision } from '../evaluation/eligibility.ts'

const Job = z.object({
  repo: z.string(),
  id: z.string(),
  digest: z.string(),
  generation: z.number(),
  nextAt: z.number().default(0),
  error: z.string().optional(),
})
export class IndexJobs {
  private cursor = ''
  constructor(
    readonly store: SqliteStore,
    readonly index: {
      index(repo: string, id: string, signal: AbortSignal): Promise<boolean>
    },
    readonly pageSize: number,
    readonly retryMs: number,
  ) {}
  reconcile(repos: readonly string[], model: string, dimensions: number): void {
    for (const repo of new Set(repos)) {
      let cursor = ''
      for (;;) {
        const rows = this.store.page(
          'pages:' + repo,
          cursor,
          this.pageSize,
          this.store.maxRecordBytes * this.pageSize,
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
          const vector = this.store.get(
            'vectors:' + repo,
            row.id,
            z.object({
              model: z.string(),
              generation: z.number().default(0),
              digest: z.string(),
              vector: z.array(z.number()),
            }),
          )
          if (
            !page.pending &&
            canIndexRevision(
              this.store,
              repo,
              row.id,
              page.digest,
              page.generation,
            ) &&
            !row.id.includes('/rules/') &&
            (!vector ||
              vector.model !== model ||
              vector.vector.length !== dimensions ||
              vector.generation !== page.generation ||
              vector.digest !== page.digest)
          ) {
            const existing = this.store.get('wiki-index', row.id, Job)
            if (
              !existing ||
              existing.generation !== page.generation ||
              existing.digest !== page.digest
            )
              this.store.put('wiki-index', row.id, {
                repo,
                id: row.id,
                generation: page.generation,
                digest: page.digest,
              })
          }
          cursor = row.id
        }
      }
    }
  }
  async runNext(signal: AbortSignal): Promise<boolean> {
    const rows = this.store.page(
      'wiki-index',
      this.cursor,
      this.pageSize,
      this.store.maxRecordBytes * this.pageSize,
    )
    if (!rows.length) {
      this.cursor = ''
      return false
    }
    for (const row of rows) {
      this.cursor = row.id
      const job = Job.parse(row.value)
      if (
        !canIndexRevision(
          this.store,
          job.repo,
          job.id,
          job.digest,
          job.generation,
        )
      ) {
        this.store.delete('wiki-index', job.id)
        return true
      }
      if (this.retryMs && job.nextAt > Date.now()) continue
      try {
        const indexed = await this.index.index(job.repo, job.id, signal)
        signal.throwIfAborted()
        const current = this.store.get('wiki-index', job.id, Job)
        if (!indexed && current?.generation === job.generation)
          throw new Error(
            'Current page is not ready for indexing. Review its pending write or external edits.',
          )
        if (
          indexed &&
          current?.generation === job.generation &&
          current.digest === job.digest
        )
          this.store.delete('wiki-index', job.id)
      } catch (error) {
        if (signal.aborted) throw error
        const current = this.store.get('wiki-index', job.id, Job)
        if (current?.generation === job.generation)
          this.store.put('wiki-index', job.id, {
            ...job,
            nextAt: Date.now() + this.retryMs,
            error: error instanceof Error ? error.message : String(error),
          })
      }
      return true
    }
    return false
  }
}
