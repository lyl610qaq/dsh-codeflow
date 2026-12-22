/** Isolated, read-only DSH assessment with strictly validated evidence references. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { SessionId } from '@deepseek-ai/dsh-session'
import '@deepseek-ai/dsh-agent'
import '@deepseek-ai/dsh-subagent'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import type { ObjectJsonSchema, JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { defineTool, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import type { ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import type { Config } from '../config.ts'
import { LylflowError } from '../error.ts'
import {
  DimensionResult,
  JudgeAssessment,
  ClaimCheck,
  CheckRequest,
} from './types.ts'
import type { EvidenceObservation } from './types.ts'
import type { EvaluationInput, JudgeIdentity } from './types.ts'
import { buildJudgePrompt } from './rubric.ts'
import { initialCitationIds, isCitable, judgeObservation } from './citations.ts'

/** An assessment implementation owns cancellation and releases its Session before settling. */
export interface JudgePort {
  readonly identity: JudgeIdentity
  assess(
    input: EvaluationInput,
    runtime: JudgeRuntime,
    signal: AbortSignal,
  ): Promise<JudgeAssessment>
}

/** Host functions available exclusively to the isolated investigating Judge. */
export interface JudgeRuntime {
  runId: string
  /** Remaining Host reservations across all attempts of this candidate and policy. */
  remainingBudget?(): { calls: number; rounds: number; evidenceBytes: number }
  plan(claims: ClaimCheck[]): void
  executeRound(
    requests: CheckRequest[],
    signal: AbortSignal,
  ): Promise<EvidenceObservation[]>
  observations(): EvidenceObservation[]
  recordUsage?(inputTokens: number | null, outputTokens: number | null): void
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
  observations: EvidenceObservation[] = [],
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
  if (
    new Set(assessment.checks.map((claim) => claim.claimId)).size !==
    assessment.checks.length
  )
    throw new LylflowError(
      'EVALUATION_INVALID',
      'Judge claim IDs must be unique',
    )
  const known = new Set([
    ...initialCitationIds(input),
    ...observations.filter(isCitable).map((item) => item.evidenceId),
  ])
  const references = [
    ...Object.values(assessment.dimensions).flatMap(
      (dimension) => dimension.evidenceIds,
    ),
    ...assessment.toolCalls.flatMap((call) => call.evidenceIds),
    ...assessment.change.evidenceIds,
    ...assessment.findings.flatMap((finding) => finding.evidenceIds),
    ...assessment.checks.flatMap((claim) => [
      ...claim.supportingIds,
      ...claim.refutingIds,
    ]),
  ]
  if (references.some((id) => !known.has(id)))
    throw new LylflowError(
      'EVALUATION_INVALID',
      'Judge cited unknown, incomplete or unavailable evidence',
    )
  return assessment
}

const string = { type: 'string' } as const
const evidenceIds = { type: 'array', items: string } as const
const requiredString = { ...string, required: true } as const
const requiredIds = { ...evidenceIds, required: true } as const
const claimSchema = {
  type: 'object',
  properties: {
    claimId: requiredString,
    text: requiredString,
    dimensions: {
      type: 'array',
      required: true,
      items: {
        type: 'string',
        enum: [
          'toolAccuracy',
          'resultQuality',
          'contentDifference',
          'sourceCredibility',
          'completeness',
          'consistency',
          'retrievalQuality',
        ],
      },
    },
    required: { type: 'boolean', required: true },
    status: {
      type: 'string',
      required: true,
      enum: ['supported', 'refuted', 'unresolved'],
    },
    supportingIds: requiredIds,
    refutingIds: requiredIds,
    reason: requiredString,
  },
  additionalProperties: false,
} as const satisfies ValueSchemaSpec
const requestSchema = {
  type: 'object',
  properties: {
    checkId: requiredString,
    claimId: requiredString,
    reason: requiredString,
    kind: {
      type: 'string',
      required: true,
      enum: [
        'read_source',
        'read_repository',
        'read_wiki',
        'search_wiki',
        'read_trace',
        'read_retrieval',
        'run_verification',
      ],
    },
    handle: requiredString,
    query: string,
    cursor: string,
  },
  additionalProperties: false,
} as const satisfies ValueSchemaSpec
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
    checks: { type: 'array', items: valueSchemaSpecToJsonSchema(claimSchema) },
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
  required: ['dimensions', 'toolCalls', 'change', 'findings', 'checks'],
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
  const identity = Object.freeze({ ...selection })
  return {
    identity,
    async assess(input, runtime, callerSignal) {
      const stop = new AbortController()
      const signal = AbortSignal.any([callerSignal, stop.signal])
      signal.throwIfAborted()
      const parentId = SessionId(randomUUID())
      const childId = SessionId(randomUUID())
      let requestFailure: LylflowError | undefined
      const stopStream = ctx.on('llm/stream', async function* (options, next) {
        if (options.sessionId !== childId) {
          yield* next()
          return
        }
        if (
          Buffer.byteLength(
            JSON.stringify({
              messages: options.messages,
              tools: options.tools,
              system: options.system,
            }),
          ) > config.evaluation.inputBytes
        ) {
          requestFailure = new LylflowError(
            'EVALUATION_INPUT_LIMIT',
            'Judge request exceeds the model context byte budget',
          )
          stop.abort(requestFailure)
          throw requestFailure
        }
        let usage: { inputTokens: number; outputTokens: number } | undefined
        try {
          for await (const chunk of next()) {
            if (chunk.type === 'usage') usage = chunk.usage
            yield chunk
          }
        } finally {
          runtime.recordUsage?.(
            usage?.inputTokens ?? null,
            usage?.outputTokens ?? null,
          )
        }
      })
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
        if (agent.id === childId) {
          agent.ctx.effect(() =>
            tools.register(
              defineTool({
                name: 'judge_plan',
                description:
                  'Plan claims to verify. Host-required claims cannot be removed or weakened. Planning does not count as evidence.',
                parameters: {
                  claims: { type: 'array', items: claimSchema, required: true },
                },
                output: {
                  schema: { type: 'string' },
                  render: (_args, value) => [{ type: 'text', text: value }],
                },
                async execute(args) {
                  try {
                    runtime.plan(ClaimCheck.array().parse(args.claims))
                    return JSON.stringify({
                      runId: runtime.runId,
                      status: 'planned',
                      remainingBudget: runtime.remainingBudget?.(),
                    })
                  } catch (error) {
                    stop.abort(error)
                    throw error
                  }
                },
              }),
            ),
          )
          agent.ctx.effect(() =>
            tools.register(
              defineTool({
                name: 'judge_check',
                description:
                  'Run a nonempty round of scoped checks. Omit query except for search_wiki. Only citable=true results expose an evidenceId. Use contentRef for paging. Each request consumes one call, including failures.',
                parameters: {
                  requests: {
                    type: 'array',
                    items: requestSchema,
                    required: true,
                  },
                },
                output: {
                  schema: { type: 'string' },
                  render: (_args, value) => [{ type: 'text', text: value }],
                },
                async execute(args, exec) {
                  try {
                    const requests = CheckRequest.array().parse(args.requests)
                    const observations = await runtime.executeRound(
                      requests,
                      exec.signal,
                    )
                    return JSON.stringify({
                      remainingBudget: runtime.remainingBudget?.(),
                      guidance: requests.some(
                        (r) => r.query && r.kind !== 'search_wiki',
                      )
                        ? 'For non-search reads omit query and retry the original handle with a new checkId.'
                        : undefined,
                      observations: observations.map(judgeObservation),
                    })
                  } catch (error) {
                    stop.abort(error)
                    throw error
                  }
                },
              }),
            ),
          )
        }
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
        if (requestFailure) throw requestFailure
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
        return validateJudgeAssessment(
          result.structured,
          input,
          runtime.observations(),
        )
      } finally {
        stopStream()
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
