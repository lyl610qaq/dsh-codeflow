/** Deployment policy and independent content admission thresholds. */
import { z } from 'zod'
import { LylflowError } from '../error.ts'
import { EvaluationDecision, JudgeAssessment, RuleFacts } from './types.ts'

const positive = z.number().int().positive()
const score = z.number().finite().positive().max(100)

export const EvaluationPolicy = z.object({
  version: z.literal(1).default(1),
  thresholds: z
    .object({
      resultQuality: score.default(90),
      sourceCredibility: score.default(90),
      completeness: score.default(80),
      consistency: score.default(90),
    })
    .prefault({}),
  warningBelow: z
    .object({
      toolAccuracy: score.default(80),
      retrievalQuality: score.default(80),
    })
    .prefault({}),
  timeoutMs: positive.default(120000),
  infraRetries: z.number().int().nonnegative().default(2),
  inputBytes: positive.default(524288),
  reportBytes: positive.default(65536),
  traceCalls: positive.default(1000),
  traceBytes: positive.default(4194304),
  relatedPages: positive.default(4),
  referenceBytes: positive.default(1048576),
  referenceEntries: positive.default(1000),
})
export type EvaluationPolicy = z.infer<typeof EvaluationPolicy>

/** Decide admission after validating JSON-derived scores and host-computed evidence.
 * @param facts Deterministic content and process observations.
 * @param assessment Complete semantic assessment from the isolated Judge.
 * @param policy Deployment thresholds and warning levels.
 * @returns Admission decision; unavailable required evidence throws an evaluation failure.
 */
export function decideEvaluation(
  facts: RuleFacts,
  assessment: JudgeAssessment,
  policy: EvaluationPolicy,
): EvaluationDecision {
  const parsedFacts = RuleFacts.safeParse(facts)
  const parsedAssessment = JudgeAssessment.safeParse(assessment)
  const parsedPolicy = EvaluationPolicy.safeParse(policy)
  if (
    !parsedFacts.success ||
    !parsedAssessment.success ||
    !parsedPolicy.success
  )
    throw new LylflowError(
      'EVALUATION_INVALID',
      'Evaluation fields or scores are invalid',
    )
  if (facts.sourceIntegrity.status === 'unavailable')
    throw new LylflowError(
      'EVALUATION_INVALID',
      'Core source integrity is unavailable',
    )

  const reasons: string[] = []
  const annotations: string[] = []
  for (const key of [
    'resultQuality',
    'sourceCredibility',
    'completeness',
    'consistency',
  ] as const) {
    const dimension = assessment.dimensions[key]
    if (
      key === 'consistency' &&
      dimension.status === 'not_applicable' &&
      facts.comparisonCount === 0
    )
      continue
    if (dimension.status !== 'scored')
      throw new LylflowError(
        'EVALUATION_INVALID',
        'Required content score is unavailable: ' + key,
      )
    if (dimension.score < policy.thresholds[key])
      reasons.push(key + ' below ' + policy.thresholds[key])
  }
  if (facts.sourceIntegrity.status === 'invalid')
    reasons.push('sourceIntegrity: ' + facts.sourceIntegrity.reason)
  if (facts.candidateEmpty) reasons.push('Candidate content is empty')
  for (const finding of assessment.findings)
    if (finding.code !== 'observation')
      reasons.push(finding.code + ': ' + finding.message)
  for (const key of ['toolAccuracy', 'retrievalQuality'] as const) {
    const dimension = assessment.dimensions[key]
    if (dimension.status === 'unavailable')
      annotations.push(key + ' unavailable: ' + dimension.reason)
    else if (
      dimension.status === 'scored' &&
      dimension.score < policy.warningBelow[key]
    )
      annotations.push(
        key + ' below ' + policy.warningBelow[key] + ': ' + dimension.reason,
      )
  }
  let kind: EvaluationDecision['kind'] = 'accepted'
  if (annotations.length) kind = 'accepted_with_annotations'
  if (reasons.length) kind = 'rejected'
  return {
    kind,
    reasons,
    annotations,
  }
}
