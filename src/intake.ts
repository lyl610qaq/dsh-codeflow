/** Source-bound intake with durable deduplication and bounded admission. */
import { z } from 'zod'
import { taskId } from './ids.ts'
import { Submission, Target } from './store.ts'
import type { RequirementSubmission, Route } from './store.ts'
import type { SqliteStore } from './sqlite-store.ts'
import { LylflowError } from './error.ts'

export function createIntake(
  store: SqliteStore,
  routes: Route[],
  limits: {
    maxRequests: number
    maxInputBytes: number
    maxRecordBytes: number
  },
) {
  const resolved = routes.map((route) => Target.parse(route))
  const readers = new Map<
    string,
    (
      project: string,
      requirement: string,
      signal?: AbortSignal,
    ) => Promise<RequirementSubmission>
  >()
  let requests = 0
  let bytes = 0
  let stopping = false
  return {
    readers,
    close() {
      stopping = true
      readers.clear()
    },
    register(
      sourceId: string,
      reader: (
        project: string,
        requirement: string,
        signal?: AbortSignal,
      ) => Promise<RequirementSubmission>,
    ) {
      if (readers.has(sourceId))
        throw new LylflowError('SOURCE_EXISTS', 'Source already registered')
      readers.set(sourceId, reader)
      let closed = false
      return {
        async submit(
          raw: RequirementSubmission,
          signal?: AbortSignal,
        ): Promise<{
          kind: 'accepted' | 'duplicate' | 'unmapped'
          taskId?: string
        }> {
          if (closed || stopping)
            throw new LylflowError('SOURCE_CLOSED', 'Source has been closed')
          signal?.throwIfAborted()
          const size = Buffer.byteLength(JSON.stringify(raw))
          if (
            size > limits.maxRecordBytes ||
            requests >= limits.maxRequests ||
            bytes + size > limits.maxInputBytes
          )
            throw new LylflowError('LIMIT', 'Intake capacity exhausted')
          requests++
          bytes += size
          try {
            const input = Submission.parse(raw)
            const route = resolved.find(
              (route) =>
                route.sourceId === sourceId &&
                route.projectId === input.sourceProjectId,
            )
            if (!route) return { kind: 'unmapped' }
            const id = taskId(
              sourceId,
              input.sourceProjectId,
              input.externalRequirementId,
            )
            return store.transaction(() => {
              const delivery = JSON.stringify([sourceId, input.deliveryKey])
              const prior = store.get('deliveries', delivery, z.string())
              if (prior) return { kind: 'duplicate' as const, taskId: prior }
              const current = store.task(id)
              if (!current)
                store.put('tasks', id, {
                  id,
                  target: route,
                  input,
                  state: 'queued',
                  revision: 0,
                  attempts: 0,
                  evidence: {},
                  nextAt: 0,
                })
              store.put('deliveries', delivery, id)
              return {
                kind: current ? ('duplicate' as const) : ('accepted' as const),
                taskId: id,
              }
            })
          } finally {
            requests--
            bytes -= size
          }
        },
        async close() {
          closed = true
          readers.delete(sourceId)
        },
      }
    },
  }
}
