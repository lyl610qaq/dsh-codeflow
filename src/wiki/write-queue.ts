/** Short commits serialize per project with bounded admission. */
import { LylflowError } from '../error.ts'

export class ProjectWriteQueue {
  private readonly projects = new Map<
    string,
    { tail: Promise<unknown>; count: number }
  >()
  private closing = false
  constructor(readonly capacity: number) {}

  /** @returns The admitted commit result, after previous project commits finish. */
  async run<T>(
    repo: string,
    signal: AbortSignal,
    commit: () => Promise<T>,
  ): Promise<T> {
    if (this.closing) throw new LylflowError('CLOSED', 'Wiki queue is closing')
    signal.throwIfAborted()
    const state = this.projects.get(repo) ?? {
      tail: Promise.resolve(),
      count: 0,
    }
    if (state.count >= this.capacity)
      throw new LylflowError('LIMIT', 'Project write capacity exceeded')
    state.count++
    this.projects.set(repo, state)
    const operation = state.tail.then(() => {
      signal.throwIfAborted()
      if (this.closing)
        throw new LylflowError('CLOSED', 'Wiki queue is closing')
      return commit()
    })
    state.tail = operation.catch(() => undefined)
    try {
      return await operation
    } finally {
      state.count--
      if (!state.count) this.projects.delete(repo)
    }
  }

  async close(): Promise<void> {
    this.closing = true
    await Promise.all([...this.projects.values()].map((state) => state.tail))
  }
}
