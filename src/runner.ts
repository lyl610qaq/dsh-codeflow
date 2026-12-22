/** Bounded durable stage execution with quiescent shutdown. */
import type { Task, State } from './store.ts'
import type { SqliteStore } from './sqlite-store.ts'
import { z } from 'zod'
import { LylflowError } from './error.ts'
import { GitHubFailure, GitHubRateLimit } from './github/api.ts'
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
  limits: {
    maxStages: number
    pollMs: number
    repairLimit: number
    evaluationRetries?: number
    mergeMaxBackoffMs?: number
    webhook?: boolean
    mergeAttempts?: number
  },
  background?: { runNext(signal: AbortSignal): Promise<boolean> },
) {
  const active = new Map<string, Promise<void>>()
  const taskControllers = new Map<string, AbortController>()
  const cancelling = new Set<string>()
  const controller = new AbortController()
  let closed = false
  let scheduled = false
  let fatal: unknown
  let preferBackground = false
  async function run(id: string) {
    const taskController = new AbortController()
    taskControllers.set(id, taskController)
    const signal = AbortSignal.any([controller.signal, taskController.signal])
    let task = store.task(id)!
    try {
      if (
        task.state === 'writing_wiki' &&
        task.evidence.githubSnapshot !== undefined &&
        store.get(
          'github-snapshot-targets',
          task.target.repoId,
          z.object({ id: z.string() }),
        )?.id !== id
      )
        throw new LylflowError(
          'SNAPSHOT_SUPERSEDED',
          'A newer branch target superseded this snapshot',
        )
      const hint =
        limits.webhook && task.state === 'awaiting_merge'
          ? store.get(
              'merges',
              id,
              z.object({
                delivery: z.string().default('legacy'),
                repoId: z.string(),
                prNumber: z.number(),
                action: z.string().optional(),
              }),
            )
          : undefined
      if (limits.webhook && task.state === 'awaiting_merge' && !hint) return
      if (
        hint &&
        (hint.repoId !== task.target.repoId ||
          hint.prNumber !== task.evidence.prNumber)
      )
        throw new LylflowError(
          'PR_IDENTITY',
          'Merge event does not match the published PR',
        )
      if (task.state === 'queued') {
        store.save(
          { ...task, state: 'planning', revision: task.revision + 1 },
          task.revision,
        )
        task = store.task(id)!
      }
      const stage = stages[task.state]
      if (!stage) throw new Error('Missing stage: ' + task.state)
      const outcome = await stage(task, signal)
      signal.throwIfAborted()
      if (hint?.action === 'closed' && outcome.kind === 'waiting') {
        const latest = store.get(
          'merges',
          id,
          z.object({ delivery: z.string().optional() }),
        )
        if (latest?.delivery === hint.delivery)
          throw new LylflowError(
            'PR_NOT_VISIBLE',
            'Closing event received but the PR is still open. Check its current state.',
          )
      }
      const base = { ...task, revision: task.revision + 1 }
      if (task.state === 'awaiting_merge') {
        delete base.error
        delete base.resumeAt
        delete base.evidence.mergePollFailures
        base.attempts = 0
      }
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
            hint?.delivery,
          )
          break
        case 'waiting':
          store.save(
            { ...base, nextAt: hint ? 0 : Date.now() + limits.pollMs },
            task.revision,
            hint?.delivery,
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
      if (!signal.aborted) {
        if (
          error instanceof LylflowError &&
          error.code === 'LYLFLOW_SNAPSHOT_SUPERSEDED'
        ) {
          store.save(
            {
              ...task,
              state: 'cancelled',
              revision: task.revision + 1,
              error: error.message,
            },
            task.revision,
          )
          return
        }
        if (
          error instanceof LylflowError &&
          error.code === 'LYLFLOW_WIKI_SELECTION_STALE' &&
          store.task(task.id)?.revision !== task.revision
        )
          return
        if (
          task.state === 'awaiting_merge' &&
          error instanceof LylflowError &&
          (error.code === 'LYLFLOW_GITHUB_NETWORK' ||
            error.code === 'LYLFLOW_PR_NOT_VISIBLE' ||
            error instanceof GitHubRateLimit ||
            (error instanceof GitHubFailure && error.status >= 500))
        ) {
          const failures =
            z
              .number()
              .int()
              .nonnegative()
              .default(0)
              .parse(task.evidence.mergePollFailures) + 1
          if (limits.webhook && failures >= (limits.mergeAttempts ?? 1)) {
            store.save(
              {
                ...task,
                state: 'blocked',
                resumeAt: 'awaiting_merge',
                error: error.message,
                revision: task.revision + 1,
              },
              task.revision,
            )
            return
          }
          const delay = Math.min(
            limits.mergeMaxBackoffMs ?? limits.pollMs,
            limits.pollMs * 2 ** (failures - 1),
          )
          store.save(
            {
              ...task,
              revision: task.revision + 1,
              evidence: { ...task.evidence, mergePollFailures: failures },
              error: error.message,
              nextAt: Math.max(
                Date.now() + delay,
                error instanceof GitHubRateLimit ? error.retryAt : 0,
              ),
            },
            task.revision,
          )
          return
        }
        if (
          error instanceof LylflowError &&
          [
            'LYLFLOW_EVALUATION_INCONCLUSIVE',
            'LYLFLOW_EVALUATION_INPUT_LIMIT',
          ].includes(error.code)
        ) {
          store.save(
            {
              ...task,
              revision: task.revision + 1,
              state: 'blocked',
              resumeAt: 'writing_wiki',
              error: error.message,
            },
            task.revision,
          )
          return
        }
        if (
          error instanceof LylflowError &&
          error.code === 'LYLFLOW_EVALUATION_RETRY'
        ) {
          const progress = z
            .object({
              candidateId: z.string(),
              attempts: z.number().int().positive(),
            })
            .parse(task.evidence.evaluationRetry)
          const retry = progress.attempts <= (limits.evaluationRetries ?? 0)
          store.save(
            {
              ...task,
              revision: task.revision + 1,
              state: retry ? task.state : 'blocked',
              resumeAt: 'writing_wiki',
              error: error.message,
              nextAt: Date.now() + limits.pollMs,
            },
            task.revision,
          )
          return
        }
        const migrationRequired =
          error instanceof LylflowError &&
          error.code === 'LYLFLOW_WIKI_MIGRATION_REQUIRED'
        const retry =
          !(limits.webhook && task.state === 'awaiting_merge') &&
          !migrationRequired &&
          task.attempts < limits.repairLimit
        store.save(
          {
            ...task,
            revision: task.revision + 1,
            attempts: task.attempts + (migrationRequired ? 0 : 1),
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
      const ids = store.pendingIds(
        limits.maxStages + active.size,
        Date.now(),
        limits.webhook,
      )
      if (
        background &&
        !active.has('wiki-background') &&
        (preferBackground || !ids.length) &&
        active.size < limits.maxStages
      ) {
        preferBackground = false
        let progressed = false
        const promise = background
          .runNext(controller.signal)
          .then((value) => {
            progressed = value
          })
          .catch((error) => {
            if (!controller.signal.aborted) fatal = error
          })
          .finally(() => {
            active.delete('wiki-background')
            if (progressed) wake()
          })
        active.set('wiki-background', promise)
      }
      for (const id of ids) {
        if (active.size >= limits.maxStages) break
        if (active.has(id) || cancelling.has(id)) continue
        preferBackground = true
        const promise = run(id)
          .catch((error) => {
            fatal = error
          })
          .finally(() => {
            active.delete(id)
            taskControllers.delete(id)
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
    /** Serialize an Issue change against the current stage without abandoning a remote publication. */
    async reviseIssue(id: string, update: (task: Task) => void) {
      if (cancelling.has(id))
        throw new LylflowError('BUSY', 'Task is being changed')
      cancelling.add(id)
      try {
        const current = store.task(id)
        if (!current) return
        if (
          ['planning', 'implementing', 'verifying', 'publishing'].includes(
            current.state,
          )
        )
          taskControllers.get(id)?.abort()
        await active.get(id)
        controller.signal.throwIfAborted()
        const latest = store.task(id)
        if (latest) update(latest)
      } finally {
        cancelling.delete(id)
      }
    },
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
      if (task?.evidence.wikiConflict) {
        const candidate = store.get(
          'conflicts:' + task.target.repoId,
          String(task.evidence.wikiConflict),
          z.object({ state: z.string() }),
        )
        if (candidate?.state === 'pending')
          throw new Error('Resolve the Wiki conflict before retrying')
      }
      if (task?.evidence.quarantined)
        throw new Error(
          'Checkout is quarantined; inspect surviving processes before manual recovery',
        )
      if (!task || task.state !== 'blocked' || !task.resumeAt)
        throw new Error('Task is not retryable')
      if (limits.webhook && task.resumeAt === 'awaiting_merge') {
        store.put('merges', task.id, {
          delivery: crypto.randomUUID(),
          repoId: task.target.repoId,
          prNumber: task.evidence.prNumber,
        })
        delete task.evidence.mergePollFailures
      }
      const {
        evaluationRetry: _evaluationRetry,
        snapshotFailures: _snapshotFailures,
        ...evidence
      } = task.evidence
      store.save(
        {
          ...task,
          state: task.resumeAt,
          error: undefined,
          resumeAt: undefined,
          attempts: 0,
          evidence,
          nextAt: 0,
          revision: task.revision + 1,
        },
        task.revision,
      )
      wake()
    },
    async cancel(id: string, paused: boolean) {
      if (cancelling.has(id))
        throw new Error('Task cancellation is already in progress')
      cancelling.add(id)
      try {
        taskControllers.get(id)?.abort()
        await active.get(id)
        const task = store.task(id)
        if (!task || ['completed', 'cancelled'].includes(task.state)) return
        store.save(
          {
            ...task,
            state: paused ? 'blocked' : 'cancelled',
            resumeAt: task.state,
            error: paused ? 'Paused by operator' : 'Cancelled by operator',
            revision: task.revision + 1,
          },
          task.revision,
        )
      } finally {
        cancelling.delete(id)
        wake()
      }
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
