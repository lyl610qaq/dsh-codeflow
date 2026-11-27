/** Bounded durable stage execution with quiescent shutdown. */
import type { Task, State } from './store.ts'
import type { SqliteStore } from './sqlite-store.ts'
export type Outcome =
  | { kind: 'advance'; evidence?: Record<string, unknown> }
  | { kind: 'waiting' }
  | { kind: 'blocked'; error: string }
  | { kind: 'cancelled' }
export type Stages = Partial<
  Record<State, (task: Task, signal: AbortSignal) => Promise<Outcome>>
>
const next: Partial<Record<State, State>> = {
  queued: 'planning',
  planning: 'implementing',
  implementing: 'verifying',
  verifying: 'publishing',
  publishing: 'awaiting_merge',
  awaiting_merge: 'writing_wiki',
  writing_wiki: 'indexing',
  indexing: 'completed',
}
export function createRunner(
  store: SqliteStore,
  stages: Stages,
  limits: { maxStages: number; pollMs: number; repairLimit: number },
) {
  const active = new Map<string, Promise<void>>()
  const controller = new AbortController()
  let closed = false
  let scheduled = false
  let fatal: unknown
  async function run(id: string) {
    let task = store.task(id)!
    try {
      if (task.state === 'queued') {
        store.save(
          { ...task, state: 'planning', revision: task.revision + 1 },
          task.revision,
        )
        task = store.task(id)!
      }
      const stage = stages[task.state]
      if (!stage) throw new Error('Missing stage: ' + task.state)
      const outcome = await stage(task, controller.signal)
      controller.signal.throwIfAborted()
      const base = { ...task, revision: task.revision + 1 }
      switch (outcome.kind) {
        case 'advance':
          store.save(
            {
              ...base,
              state: next[task.state]!,
              attempts: task.state === 'implementing' ? task.attempts : 0,
              evidence: { ...task.evidence, ...outcome.evidence },
              nextAt: 0,
            },
            task.revision,
          )
          break
        case 'waiting':
          store.save(
            { ...base, nextAt: Date.now() + limits.pollMs },
            task.revision,
          )
          break
        case 'blocked':
          if (
            task.state === 'verifying' &&
            task.attempts < limits.repairLimit &&
            !task.evidence.quarantined
          ) {
            store.save(
              {
                ...base,
                state: 'implementing',
                attempts: task.attempts + 1,
                error: outcome.error,
                nextAt: 0,
              },
              task.revision,
            )
            break
          }
          store.save(
            {
              ...base,
              state: 'blocked',
              resumeAt: task.state,
              error: outcome.error,
            },
            task.revision,
          )
          break
        case 'cancelled':
          store.save({ ...base, state: 'cancelled' }, task.revision)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const retry = task.attempts < limits.repairLimit
        store.save(
          {
            ...task,
            revision: task.revision + 1,
            attempts: task.attempts + 1,
            state: retry ? task.state : 'blocked',
            resumeAt: task.state,
            error: error instanceof Error ? error.message : String(error),
            nextAt: Date.now() + limits.pollMs,
          },
          task.revision,
        )
      }
    }
  }
  function wake() {
    if (closed || scheduled || fatal) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (closed) return
      const ids = store.pendingIds(limits.maxStages + active.size)
      for (const id of ids) {
        if (active.size >= limits.maxStages) break
        if (active.has(id)) continue
        const promise = run(id)
          .catch((error) => {
            fatal = error
          })
          .finally(() => {
            active.delete(id)
            wake()
          })
        active.set(id, promise)
      }
    })
  }
  const timer = setInterval(wake, limits.pollMs)
  timer.unref()
  return {
    wake,
    status: (id: string) => store.task(id),
    async idle() {
      do {
        await new Promise<void>((resolve) => setImmediate(resolve))
        await Promise.all(active.values())
      } while (scheduled || active.size)
      if (fatal) throw fatal
    },
    retry(id: string) {
      if (active.has(id)) throw new Error('Task is still active')
      const task = store.task(id)
      if (task?.evidence.quarantined)
        throw new Error(
          'Checkout is quarantined; inspect surviving processes before manual recovery',
        )
      if (!task || task.state !== 'blocked' || !task.resumeAt)
        throw new Error('Task is not retryable')
      store.save(
        {
          ...task,
          state: task.resumeAt,
          attempts: 0,
          nextAt: 0,
          revision: task.revision + 1,
        },
        task.revision,
      )
      wake()
    },
    async close() {
      closed = true
      clearInterval(timer)
      controller.abort()
      await Promise.all(active.values())
      if (fatal) throw fatal
    },
  }
}
