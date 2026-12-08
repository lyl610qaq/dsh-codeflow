/** DSH children own their exact activation and scoped repository tooling. */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import '@deepseek-ai/dsh-agent'
import '@deepseek-ai/dsh-subagent'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { Config } from './config.ts'
import { registerRepositoryTools } from './repository-tools.ts'
import { commandPort } from './subprocess.ts'
import { readRepository } from './repository-context.ts'
import { LylflowError } from './error.ts'
import { registerWikiReadTool } from './wiki/read-tool.ts'
import type { WikiReaderBinding } from './wiki/read-tool.ts'
import { attachDshTrace } from './evaluation/dsh-trace.ts'
import type { EvaluationStore } from './evaluation/store.ts'
export async function runChild(
  ctx: Context,
  parent: Agent,
  cwd: string,
  phase: 'planning' | 'implementing',
  prompt: string,
  schema: ObjectJsonSchema,
  config: Config,
  checks: Config['repositories'][number]['checks'],
  signal: AbortSignal,
  _gitAdminRoot?: string,
  recordChild?: (id: string) => void,
  wikiBinding?: WikiReaderBinding,
  trace?: {
    repoId: string
    taskId: string
    attemptId: string
    phase: 'planning' | 'implementing' | 'wiki'
    store: EvaluationStore
  },
): Promise<unknown> {
  const childId = SessionId(randomUUID())
  recordChild?.(childId)
  const limits = {
    maxFiles: config.limits.contextFiles,
    maxBytes: config.limits.contextBytes,
  }
  const brief = await readRepository(cwd, '.', 'conventions', limits)
  if (wikiBinding)
    brief.files = brief.files.filter(
      (file) => file.role === 'explicit' && file.path.endsWith('AGENTS.md'),
    )
  const unlisten = ctx.on('agent/created', ({ agent }) => {
    if (agent.id === childId) {
      setSandboxMode(
        agent.session,
        phase === 'planning' ? 'read-only' : 'workspace-write',
      )
      const sandboxPolicy = agent.ctx.get('sandboxPolicy')
      const tools = agent.ctx.get('tools')
      if (!sandboxPolicy || !tools)
        throw new LylflowError(
          'AGENT_POLICY',
          'Child preset must provide sandboxPolicy and tools',
        )
      const policy = sandboxPolicy.resolve({ session: agent.session })
      if (policy.additionalWritableRoots?.length)
        throw new LylflowError(
          'AGENT_POLICY',
          'Child preset grants writable roots outside its checkout',
        )
      // Candidate Git metadata is written by the Host after the child finishes.
      tools.restrict({
        // Restrictions select inherited tools; registrations below remain local and callable.
        allow: phase === 'planning' ? [] : config.implementationTools,
      })
      agent.ctx.effect(() =>
        registerRepositoryTools(
          agent.ctx,
          cwd,
          phase,
          commandPort(ctx),
          checks,
          limits,
        ),
      )
      if (wikiBinding)
        agent.ctx.effect(() => registerWikiReadTool(agent.ctx, wikiBinding))
    }
    return undefined
  })
  let activation: SubagentActivation | undefined
  const stopTrace = trace
    ? attachDshTrace(
        ctx,
        {
          repoId: trace.repoId,
          taskId: trace.taskId,
          attemptId: trace.attemptId,
          phase: trace.phase,
          sessionId: childId,
        },
        trace.store,
      )
    : undefined
  try {
    activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      parent,
      childId,
      cwd,
      agentPreset: config.agentPreset,
      label: 'Lylflow ' + phase,
      delivery: 'caller',
      signal,
      outputSchema: schema,
      prompt: [
        {
          type: 'text',
          text:
            'Follow the applicable repository instructions and existing module structure, coding conventions and tests.\nRepository context\n' +
            JSON.stringify(brief) +
            '\nTask\n' +
            prompt,
        },
      ],
    })
    const abort = () => {
      void activation
        ?.dispose()
        .catch((error) => ctx.logger.error('Child cancellation failed', error))
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      if (signal.aborted) await activation.dispose()
      const result = await activation.result
      if (result.stopReason !== 'completed' || result.structured === undefined)
        throw new LylflowError(
          'AGENT',
          'Child ' +
            childId +
            ' stopped (' +
            result.stopReason +
            '). ' +
            (result.diagnostic ??
              'No validated structured result was produced. Inspect the child Session before retrying.'),
        )
      return result.structured
    } finally {
      signal.removeEventListener('abort', abort)
    }
  } finally {
    unlisten()
    try {
      await activation?.dispose()
    } finally {
      stopTrace?.()
    }
  }
}
