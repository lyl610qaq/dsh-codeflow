/** Own long management operations until they have stopped using Host storage. */
import { LylflowError } from '../error.ts'

export class WikiOperations {
  private readonly controller = new AbortController()
  private readonly active = new Set<Promise<unknown>>()
  async run<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.controller.signal.aborted)
      throw new LylflowError('CLOSED', 'Wiki management is stopping')
    const promise = operation(this.controller.signal)
    this.active.add(promise)
    try {
      return await promise
    } finally {
      this.active.delete(promise)
    }
  }
  async close(): Promise<void> {
    this.controller.abort()
    await Promise.allSettled(this.active)
  }
}
