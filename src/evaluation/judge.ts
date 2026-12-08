/** Isolated, read-only DSH assessment with strictly validated evidence references. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { SessionId } from '@deepseek-ai/dsh-session'
import '@deepseek-ai/dsh-agent'
import '@deepseek-ai/dsh-subagent'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import type { ObjectJsonSchema, JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import type { Config } from '../config.ts'
import { LylflowError } from '../error.ts'
import { DimensionResult, JudgeAssessment } from './types.ts'
import type { EvaluationInput, JudgeIdentity } from './types.ts'
import { buildJudgePrompt } from './rubric.ts'

/** An assessment implementation owns cancellation and releases its Session before settling. */
export interface JudgePort {
  readonly identity: JudgeIdentity
  assess(input: EvaluationInput, signal: AbortSignal): Promise<JudgeAssessment>
}

const processMissing = () => ({
  status: 'unavailable' as const,
  score: null,
  reason: 'Judge did not provide a process assessment',
  evidenceIds: [],
})
const Output = JudgeAssessment.extend({
  dimensions: JudgeAssessment.shape.dimensions.extend({
    toolAccuracy: DimensionResult.optional(),
    retrievalQuality: DimensionResult.optional(),
  }),
})

/** Validate external Judge JSON, preserving missing process data without inventing scores.
 * @param raw Structured output from the model or a test adapter.
 * @param input Exact evidence snapshot used by this assessment.
 * @returns Complete seven-dimension assessment or a coded evaluation failure.
 */
export function validateJudgeAssessment(
  raw: unknown,
  input: EvaluationInput,
): JudgeAssessment {
  const parsed = Output.safeParse(raw)
  if (!parsed.success)
    throw new LylflowError(
      'EVALUATION_INVALID',
      'Judge output is missing required fields or has invalid scores',
      { cause: parsed.error },
    )
  const assessment = JudgeAssessment.parse({
    ...parsed.data,
    dimensions: {
      ...parsed.data.dimensions,
      toolAccuracy: parsed.data.dimensions.toolAccuracy ?? processMissing(),
      retrievalQuality:
        parsed.data.dimensions.retrievalQuality ?? processMissing(),
    },
  })
  const known = new Set([
    input.candidate.candidateId,
    ...input.sources.map((source) => source.ref.id),
    ...input.related.map((page) => page.pageId),
    ...input.toolTraceIds,
    ...input.retrievalIds,
    ...input.evidenceRecords.map((record) => record.id),
    ...(input.previous ? [input.previous.pageId] : []),
  ])
  const references = [
    ...Object.values(assessment.dimensions).flatMap(
      (dimension) => dimension.evidenceIds,
    ),
    ...assessment.toolCalls.flatMap((call) => call.evidenceIds),
    ...assessment.change.evidenceIds,
    ...assessment.findings.flatMap((finding) => finding.evidenceIds),
  ]
  if (references.some((id) => !known.has(id)))
    throw new LylflowError(
      'EVALUATION_INVALID',
      'Judge references evidence outside this input',
    )
  return assessment
}

const string: JsonSchemaNode = { type: 'string' }
const evidenceIds: JsonSchemaNode = { type: 'array', items: string }
const dimension: JsonSchemaNode = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['scored', 'unavailable', 'not_applicable'],
    },
    score: { oneOf: [{ type: 'number' }, { type: 'null' }] },
    reason: string,
    evidenceIds,
  },
  required: ['status', 'score', 'reason', 'evidenceIds'],
  additionalProperties: false,
}
const outputSchema: ObjectJsonSchema = {
  type: 'object',
  properties: {
    dimensions: {
      type: 'object',
      properties: {
        toolAccuracy: dimension,
        resultQuality: dimension,
        contentDifference: dimension,
        sourceCredibility: dimension,
        completeness: dimension,
        consistency: dimension,
        retrievalQuality: dimension,
      },
      required: [
        'resultQuality',
        'contentDifference',
        'sourceCredibility',
        'completeness',
        'consistency',
      ],
      additionalProperties: false,
    },
    toolCalls: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          callId: string,
          judgment: {
            type: 'string',
            enum: ['correct', 'incorrect', 'unassessable'],
          },
          reason: string,
          evidenceIds,
        },
        required: ['callId', 'judgment', 'reason', 'evidenceIds'],
        additionalProperties: false,
      },
    },
    change: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['addition', 'correction', 'replacement', 'duplicate'],
        },
        effectiveIncrement: string,
        evidenceIds,
      },
      required: ['kind', 'effectiveIncrement', 'evidenceIds'],
      additionalProperties: false,
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            enum: [
              'core_contradiction',
              'missing_critical_citation',
              'observation',
            ],
          },
          message: string,
          evidenceIds,
        },
        required: ['code', 'message', 'evidenceIds'],
        additionalProperties: false,
      },
    },
  },
  required: ['dimensions', 'toolCalls', 'change', 'findings'],
  additionalProperties: false,
}

/** Pin the deployment model and assess in a separate Session without repository tools.
 * @param ctx Host providing agents, presets, subagents and the default model.
 * @param config Deployment preset and assessment byte limits.
 * @param cwd Authorized repository directory used only as Session metadata.
 * @returns A port whose identity remains fixed across assessments.
 */
export function createJudge(
  ctx: Context,
  config: Config,
  cwd: string,
): JudgePort {
  const defaults = ctx.get('agentDefaultModel')
  if (!defaults)
    throw new LylflowError(
      'AGENT_MODEL',
      'Configure the DSH default model before evaluating knowledge',
    )
  const selection = { ...defaults.currentSelection() }
  const identity = Object.freeze({
    provider: selection.provider,
    model: selection.model,
  })
  return {
    identity,
    async assess(input, signal) {
      signal.throwIfAborted()
      const parentId = SessionId(randomUUID())
      const childId = SessionId(randomUUID())
      const unlisten = ctx.on('agent/created', ({ agent }) => {
        if (agent.id !== parentId && agent.id !== childId) return undefined
        setSandboxMode(agent.session, 'read-only')
        const policy = agent.ctx.get('sandboxPolicy')
        const tools = agent.ctx.get('tools')
        if (
          !policy ||
          !tools ||
          policy.resolve({ session: agent.session }).additionalWritableRoots
            ?.length
        )
          throw new LylflowError(
            'AGENT_POLICY',
            'Judge requires read-only sandbox policy without writable roots',
          )
        tools.restrict({ allow: [] })
        return undefined
      })
      let activation: SubagentActivation | undefined
      let parent: Awaited<ReturnType<typeof ctx.agents.create>> | undefined
      const abort = () => {
        void activation
          ?.dispose()
          .catch((error) =>
            ctx.logger.error('Judge cancellation failed', error),
          )
      }
      signal.addEventListener('abort', abort, { once: true })
      try {
        parent = await ctx.agents.create({
          sessionId: parentId,
          agentOptions: selection,
          meta: { cwd, agentPreset: config.agentPreset },
          setup: async (agentCtx) => {
            const presets = ctx.get('agentPresets')
            if (!presets)
              throw new LylflowError(
                'AGENT_POLICY',
                'Judge requires the configured agent preset',
              )
            await presets.mount(agentCtx, config.agentPreset)
          },
          signal,
        })
        activation = await ctx.subagents.startActivation({
          provider: 'spawn',
          parent: parent.agent,
          childId,
          cwd,
          agentOptions: selection,
          agentPreset: config.agentPreset,
          label: 'Lylflow knowledge Judge',
          delivery: 'caller',
          signal,
          outputSchema,
          prompt: [{ type: 'text', text: buildJudgePrompt(input) }],
        })
        if (signal.aborted) await activation.dispose()
        const result = await activation.result
        signal.throwIfAborted()
        if (
          result.stopReason !== 'completed' ||
          result.structured === undefined
        )
          throw new LylflowError(
            'EVALUATION_INVALID',
            'Judge did not produce a complete structured assessment: ' +
              (result.diagnostic ?? result.stopReason),
          )
        if (
          Buffer.byteLength(JSON.stringify(result.structured)) >
          config.evaluation.reportBytes
        )
          throw new LylflowError(
            'EVALUATION_REPORT_LIMIT',
            'Judge output exceeds the report byte limit',
          )
        return validateJudgeAssessment(result.structured, input)
      } finally {
        signal.removeEventListener('abort', abort)
        unlisten()
        try {
          await activation?.dispose()
        } finally {
          await parent?.dispose()
        }
      }
    },
  }
}
