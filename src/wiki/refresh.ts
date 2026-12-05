/** Serial background refresh retains visible failures without stopping unrelated tasks. */
import { z } from 'zod'
import type { SqliteStore } from '../sqlite-store.ts'
import { LylflowError } from '../error.ts'
const RefreshState = z.object({
  nextAt: z.number(),
  lastSuccessAt: z.number().nullable(),
  error: z.string().nullable(),
})
export class WikiRefresh {
  private nextProject = 0
  constructor(
    private readonly store: SqliteStore,
    private readonly projects: string[],
    private readonly intervalMs: number,
    private readonly port: {
      refresh(project: string, signal: AbortSignal): Promise<boolean>
      report(error: unknown): void
      now?: () => number
    },
  ) {}
  async runNext(signal: AbortSignal): Promise<boolean> {
    const now = this.port.now?.() ?? Date.now()
    for (let offset = 0; offset < this.projects.length; offset++) {
      const index = (this.nextProject + offset) % this.projects.length
      const project = this.projects[index]!
      signal.throwIfAborted()
      const prior = this.store.get('wiki-refresh', project, RefreshState)
      if (prior && prior.nextAt > now) continue
      this.nextProject = (index + 1) % this.projects.length
      try {
        await this.port.refresh(project, signal)
        signal.throwIfAborted()
      } catch (error) {
        signal.throwIfAborted()
        this.store.put('wiki-refresh', project, {
          nextAt: (this.port.now?.() ?? Date.now()) + this.intervalMs,
          lastSuccessAt: prior?.lastSuccessAt ?? null,
          error:
            error instanceof LylflowError ? error.code : 'LYLFLOW_WIKI_REFRESH',
        })
        this.port.report(error)
        return true
      }
      const completedAt = this.port.now?.() ?? Date.now()
      this.store.put('wiki-refresh', project, {
        nextAt: completedAt + this.intervalMs,
        lastSuccessAt: completedAt,
        error: null,
      })
      return true
    }
    return false
  }
}
