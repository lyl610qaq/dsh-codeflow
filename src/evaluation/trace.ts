/** Bounded, credential-free execution evidence shared across a task's attempts. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { EvaluationStore } from './store.ts'

/** Identifies the producer of one task's execution evidence. */
export interface TraceScope {
  repoId: string
  taskId: string
  attemptId: string
  sessionId: string
  phase: 'planning' | 'implementing' | 'wiki' | 'judge'
}

/** One observed start or final outcome, before credential removal. */
export interface ToolTraceEvent {
  callId: string
  sequence: number
  kind: 'started' | 'finished'
  tool: string
  arguments?: unknown
  status?: 'success' | 'error' | 'unknown'
  output?: unknown
}

const Scope = z.object({
  repoId: z.string(),
  taskId: z.string(),
  attemptId: z.string(),
  sessionId: z.string(),
  phase: z.enum(['planning', 'implementing', 'wiki', 'judge']),
})
const Call = z.object({
  id: z.string(),
  scope: Scope,
  callId: z.string(),
  sequence: z.number().int().nonnegative(),
  tool: z.string(),
  arguments: z.json().optional(),
  status: z.enum(['pending', 'success', 'error', 'unknown']),
  output: z.json().optional(),
  truncated: z.boolean(),
})
/** Runtime reader for credential-free durable invocation facts. */
export const ToolTraceCallSchema = Call
const State = z.object({
  ids: z.array(z.string()),
  scopes: z.array(z.string()),
  bytes: z.number().nonnegative(),
  dropped: z.number().nonnegative(),
  failures: z.number().nonnegative(),
})
/** Credential-free facts for one business tool invocation. */
export type ToolTraceCall = z.infer<typeof Call>

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}
function collection(repoId: string, taskId: string): string {
  return 'evaluation-events:' + repoId + ':' + taskId
}
function state(
  store: EvaluationStore,
  repoId: string,
  taskId: string,
): z.infer<typeof State> {
  return (
    store.readChunked(collection(repoId, taskId), 'state', State) ?? {
      ids: [],
      scopes: [],
      bytes: 0,
      dropped: 0,
      failures: 0,
    }
  )
}

/** Mark the presence of an actual runtime collector even when no tool is called.
 * @param store - Shared evaluation persistence.
 * @param scope - Exact child execution being observed.
 */
export function beginTraceScope(
  store: EvaluationStore,
  scope: TraceScope,
): void {
  if (scope.phase === 'judge') return
  store.transaction(() => {
    const current = state(store, scope.repoId, scope.taskId)
    const identity = hash(scope.sessionId)
    if (!current.scopes.includes(identity)) {
      if (current.scopes.length < store.policy.traceCalls)
        current.scopes.push(identity)
      else current.failures++
      store.writeChunked(
        collection(scope.repoId, scope.taskId),
        'state',
        current,
      )
    }
  })
}

type SafeValue =
  | null
  | boolean
  | number
  | string
  | SafeValue[]
  | { [key: string]: SafeValue }
const sensitiveKey =
  /token|password|passwd|secret|authorization|cookie|api.?key|credential/i
const credentialText =
  /(?:bearer\s+|gh[pousr]_|github_pat_|sk-|(?:token|password|secret|authorization|api[_-]?key)\s*[=:]|https?:\/\/[^\s/]+:[^\s/]+@)/i

/** Free text is represented by a digest; only short credential-free path arguments retain text. */
function sanitize(
  value: unknown,
  limit: number,
  key = '',
  depth = 0,
): { value: SafeValue; truncated: boolean } {
  if (sensitiveKey.test(key)) return { value: '[redacted]', truncated: false }
  if (value === null || typeof value === 'boolean')
    return { value, truncated: false }
  if (typeof value === 'number')
    return { value: Number.isFinite(value) ? value : null, truncated: false }
  if (typeof value === 'string') {
    const bytes = Buffer.byteLength(value)
    if (
      /^(?:path|cwd|pageId)$/.test(key) &&
      bytes <= limit &&
      !credentialText.test(value)
    )
      return { value, truncated: false }
    return {
      value: { digest: hash(value), bytes, omitted: true },
      truncated: bytes > limit,
    }
  }
  if (depth >= 6) return { value: '[depth omitted]', truncated: true }
  if (Array.isArray(value)) {
    const children = value
      .slice(0, 32)
      .map((item) => sanitize(item, limit, '', depth + 1))
    return {
      value: children.map((item) => item.value),
      truncated: value.length > 32 || children.some((item) => item.truncated),
    }
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value)
    const result: { [key: string]: SafeValue } = {}
    let truncated = entries.length > 32
    for (const [name, item] of entries.slice(0, 32)) {
      // Untrusted dictionary keys can themselves contain credentials or free text.
      const safeName = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)
        ? name
        : 'field_' + hash(name)
      const child = sanitize(item, limit, name, depth + 1)
      result[safeName] = child.value
      truncated ||= child.truncated
    }
    return { value: result, truncated }
  }
  return { value: '[unsupported value]', truncated: true }
}

/** Persist one invocation idempotently; Judge calls never enter business evidence.
 * @param store - Shared transactional evaluation persistence.
 * @param scope - Task, attempt and child Session identities.
 * @param event - Actual runtime fact, sanitized before persistence.
 */
export function recordTrace(
  store: EvaluationStore,
  scope: TraceScope,
  event: ToolTraceEvent,
): void {
  if (scope.phase === 'judge') return
  store.transaction(() => {
    const bucket = collection(scope.repoId, scope.taskId)
    const current = state(store, scope.repoId, scope.taskId)
    const id = hash(
      JSON.stringify([
        scope.sessionId,
        scope.attemptId,
        scope.phase,
        event.callId,
      ]),
    )
    const previous = store.readChunked(bucket, id, Call)
    if (
      !previous &&
      (current.ids.length >= store.policy.traceCalls ||
        current.bytes >= store.policy.traceBytes)
    ) {
      if (event.kind === 'started') current.dropped++
      store.writeChunked(bucket, 'state', current)
      return
    }
    if (previous && (event.kind === 'started' || previous.status !== 'pending'))
      return
    const limit = Math.max(
      1,
      Math.floor(
        Math.min(store.policy.reportBytes, store.policy.traceBytes) / 4,
      ),
    )
    const args =
      event.arguments === undefined
        ? undefined
        : sanitize(event.arguments, limit)
    const output =
      event.output === undefined ? undefined : sanitize(event.output, limit)
    const call: ToolTraceCall = {
      id,
      scope: {
        repoId: scope.repoId,
        taskId: scope.taskId,
        attemptId: scope.attemptId,
        sessionId: scope.sessionId,
        phase: scope.phase,
      },
      callId: event.callId,
      sequence: previous?.sequence ?? event.sequence,
      tool: event.tool,
      ...(previous?.arguments !== undefined
        ? { arguments: previous.arguments }
        : {}),
      ...(args ? { arguments: args.value } : {}),
      status:
        event.kind === 'started' ? 'pending' : (event.status ?? 'unknown'),
      ...(output ? { output: output.value } : {}),
      truncated:
        (previous?.truncated ?? false) ||
        (args?.truncated ?? false) ||
        (output?.truncated ?? false),
    }
    const previousBytes = previous
      ? Buffer.byteLength(JSON.stringify(previous))
      : 0
    let bytes = Buffer.byteLength(JSON.stringify(call))
    if (current.bytes - previousBytes + bytes > store.policy.traceBytes) {
      delete call.arguments
      delete call.output
      call.truncated = true
      bytes = Buffer.byteLength(JSON.stringify(call))
    }
    if (current.bytes - previousBytes + bytes > store.policy.traceBytes) {
      if (!previous && event.kind === 'started') current.dropped++
      else current.failures++
      store.writeChunked(bucket, 'state', current)
      return
    }
    if (!previous) current.ids.push(id)
    current.bytes += bytes - previousBytes
    store.writeChunked(bucket, id, call)
    store.writeChunked(bucket, 'state', current)
  })
}

/** Record a persistence gap without changing the child tool outcome.
 * @param store - Shared evaluation persistence.
 * @param scope - Affected child execution.
 */
export function markTraceUnavailable(
  store: EvaluationStore,
  scope: TraceScope,
): void {
  if (scope.phase === 'judge') return
  store.transaction(() => {
    const current = state(store, scope.repoId, scope.taskId)
    current.failures++
    store.writeChunked(collection(scope.repoId, scope.taskId), 'state', current)
  })
}

/** Finalize incomplete calls only after the child has reached quiescence.
 * @param store - Shared evaluation persistence.
 * @param scope - Settled child execution.
 */
export function finishTraceScope(
  store: EvaluationStore,
  scope: TraceScope,
): void {
  const snapshot = readToolTraces(store, scope.repoId, scope.taskId)
  for (const call of snapshot.calls) {
    if (call.scope.sessionId === scope.sessionId && call.status === 'pending')
      recordTrace(store, scope, {
        callId: call.callId,
        sequence: call.sequence,
        tool: call.tool,
        kind: 'finished',
        status: 'unknown',
      })
  }
}

/** Read only this task's bounded captured calls; no Session replay or tool re-execution.
 * @param store - Shared evaluation persistence.
 * @param repoId - Owning project identity.
 * @param taskId - Owning task identity.
 * @returns Captured calls, coverage gaps and an immutable-content digest.
 */
export function readToolTraces(
  store: EvaluationStore,
  repoId: string,
  taskId: string,
) {
  const current = state(store, repoId, taskId)
  const calls = current.ids
    .map((id) => store.readChunked(collection(repoId, taskId), id, Call))
    .filter((call): call is ToolTraceCall => call !== undefined)
  const unknown = calls.filter(
    (call) => call.status === 'unknown' || call.status === 'pending',
  ).length
  const truncated = calls.filter((call) => call.truncated).length
  const missing = current.ids.length - calls.length
  const partial =
    current.dropped + current.failures + unknown + truncated + missing > 0
  let status: 'complete' | 'partial' | 'unavailable' | 'not_applicable' =
    'complete'
  let reason =
    'All observed business calls were captured; free text is represented by credential-safe summaries.'
  if (partial) {
    status = 'partial'
    reason =
      'Trace contains dropped, truncated, unavailable or unknown outcomes.'
  } else if (!calls.length && !current.scopes.length) {
    status = 'unavailable'
    reason = 'No runtime collector was registered for this task.'
  } else if (!calls.length) {
    status = 'not_applicable'
    reason = 'The observed child executions made no business tool calls.'
  }
  return {
    calls,
    observed: calls.length,
    assessable: calls.length - unknown,
    dropped: current.dropped,
    truncated,
    bytes: current.bytes,
    coverage: { status, reason },
    digest: hash(
      JSON.stringify({
        calls,
        scopes: current.scopes,
        dropped: current.dropped,
        failures: current.failures,
        missing,
      }),
    ),
  }
}
