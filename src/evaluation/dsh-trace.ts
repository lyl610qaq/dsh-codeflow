/** DSH lifecycle adapter for direct, inherited and nested business tool calls. */
import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-tools'
import '@deepseek-ai/dsh-session'
import { STRUCTURED_OUTPUT_TOOL } from '@deepseek-ai/dsh-subagent'
import type { EvaluationStore } from './store.ts'
import {
  recordTrace,
  markTraceUnavailable,
  finishTraceScope,
  beginTraceScope,
} from './trace.ts'
import type { TraceScope, ToolTraceEvent } from './trace.ts'

function outcome(
  code: string | undefined,
  isError: boolean | undefined,
): 'success' | 'error' | 'unknown' {
  if (code === 'TOOL_OUTCOME_UNKNOWN' || code === 'ABORTED') return 'unknown'
  if (isError) return 'error'
  return 'success'
}

/** Attach a task-scoped runtime observer without altering tool execution.
 * @param ctx - Host context receiving descendant lifecycle events.
 * @param scope - Exact child Session and evaluation attempt.
 * @param store - Shared bounded evaluation persistence.
 * @returns Idempotent cleanup to run after child disposal settles.
 */
export function attachDshTrace(
  ctx: Context,
  scope: TraceScope,
  store: EvaluationStore,
): () => void {
  if (scope.phase === 'judge') return () => {}
  let sequence = 0
  let disposed = false
  const names = new Map<string, string>()
  try {
    beginTraceScope(store, scope)
  } catch (error) {
    ctx.logger.warn('Lylflow could not register trace coverage', error)
  }
  const capture = (event: Omit<ToolTraceEvent, 'sequence'>) => {
    if (event.tool === STRUCTURED_OUTPUT_TOOL || disposed) return
    try {
      recordTrace(store, scope, { ...event, sequence: sequence++ })
    } catch (error) {
      // Evidence loss reduces coverage; it must never turn a successful tool into a failure.
      ctx.logger.warn('Lylflow could not persist tool trace evidence', error)
      try {
        markTraceUnavailable(store, scope)
      } catch (coverageError) {
        ctx.logger.warn(
          'Lylflow could not persist trace coverage gap',
          coverageError,
        )
      }
    }
  }
  const offSession = ctx.on('session/event', (session, event) => {
    if (session.id !== scope.sessionId) return
    if (event.type === 'tool/call') {
      if (names.size < store.policy.traceCalls)
        names.set(event.data.callId, event.data.name)
      let args: unknown
      try {
        args = JSON.parse(event.data.arguments)
      } catch (error) {
        args = { invalidArguments: event.data.arguments }
      }
      capture({
        callId: event.data.callId,
        kind: 'started',
        tool: event.data.name,
        arguments: args,
      })
    } else if (event.type === 'tool/result') {
      const tool = names.get(event.data.message.toolCallId)
      if (!tool) return
      const code = event.data.error?.code
      const status = outcome(code, event.data.message.isError)
      capture({
        callId: event.data.message.toolCallId,
        kind: 'finished',
        tool,
        status,
        output: event.data.message.content,
      })
    }
  })
  const offStart = ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent?.id === scope.sessionId)
      capture({
        callId: exec.callId,
        kind: 'started',
        tool: exec.name,
        arguments: exec.arguments,
      })
    return next()
  })
  const offResult = ctx.on('tools/result', (exec, result) => {
    if (exec.agent?.id !== scope.sessionId) return undefined
    const code = result.error?.info?.code
    const status = outcome(code, result.isError)
    capture({
      callId: exec.callId,
      kind: 'finished',
      tool: exec.name,
      arguments: exec.arguments,
      status,
      output: result.content,
    })
    return undefined
  })
  return () => {
    if (disposed) return
    offSession()
    offStart()
    offResult()
    try {
      finishTraceScope(store, scope)
    } catch (error) {
      ctx.logger.warn('Lylflow could not finalize tool trace evidence', error)
    }
    disposed = true
    names.clear()
  }
}
