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
  maxToolCalls: positive.default(16),
  maxCheckRounds: positive.default(8),
  activeEvidenceBytes: positive.default(262144),
  toolResultBytes: positive.default(65536),
  maxVerificationRuns: positive.default(2),
  verificationEnabled: z.boolean().default(false),
})
export type EvaluationPolicy = z.infer<typeof EvaluationPolicy>

/** Decide admission after validating JSON-derived scores and host-computed evidence.
 * @param facts Deterministic content and process observations.
 * @param assessment Complete semantic assessment from the isolated Judge.
 * @param policy Deployment thresholds and warning levels.
 * @returns Admission decision; unresolved required evidence throws an inconclusive error.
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
  const reasons: string[] = []
  const annotations: string[] = []
  const gaps: string[] = []
  if (facts.sourceIntegrity.status === 'unavailable')
    gaps.push('Core source integrity is unavailable')
  const coverage = facts.coverage
  const refutingIds = new Set(
    coverage?.evidence
      .filter(
        (item) =>
          item.status === 'available' &&
          item.complete &&
          item.kind !== 'search_wiki',
      )
      .map((item) => item.evidenceId),
  )
  const refutationSupported = (ids: string[]) =>
    !coverage || ids.some((id) => refutingIds.has(id))
  if (coverage) {
    const activeIds = new Set(
      coverage.evidence
        .filter((item) => item.status === 'available' && item.complete)
        .map((item) => item.evidenceId),
    )
    const validIds = new Set([...activeIds, ...coverage.initialEvidenceIds])
    const cited = [
      ...Object.values(assessment.dimensions).flatMap(
        (item) => item.evidenceIds,
      ),
      ...assessment.findings.flatMap((item) => item.evidenceIds),
      ...assessment.toolCalls.flatMap((item) => item.evidenceIds),
      ...assessment.change.evidenceIds,
      ...assessment.checks.flatMap((item) => [
        ...item.supportingIds,
        ...item.refutingIds,
      ]),
    ]
    if (cited.some((id) => !validIds.has(id)))
      throw new LylflowError(
        'EVALUATION_INVALID',
        'Assessment cites unknown, unavailable or incomplete evidence',
      )
    for (const finding of assessment.findings)
      if (
        finding.code !== 'observation' &&
        !finding.evidenceIds.some((id) => activeIds.has(id))
      )
        throw new LylflowError(
          'EVALUATION_INVALID',
          'Critical finding requires complete investigation evidence',
        )
    for (const key of [
      'resultQuality',
      'sourceCredibility',
      'completeness',
      'consistency',
    ] as const)
      if (
        assessment.dimensions[key].status === 'scored' &&
        !assessment.dimensions[key].evidenceIds.some((id) => activeIds.has(id))
      )
        throw new LylflowError(
          'EVALUATION_INVALID',
          'Scored content requires complete investigation evidence: ' + key,
        )
    for (const claim of coverage.requiredChecks.filter(
      (item) =>
        item.required &&
        item.dimensions.some((key) =>
          [
            'resultQuality',
            'sourceCredibility',
            'completeness',
            'consistency',
          ].includes(key),
        ),
    )) {
      const checked = assessment.checks.find(
        (item) => item.claimId === claim.claimId,
      )
      if (!checked || checked.status === 'unresolved')
        gaps.push('Unresolved required claim: ' + claim.claimId)
      else if (
        checked.text !== claim.text ||
        !checked.required ||
        claim.dimensions.some((key) => !checked.dimensions.includes(key))
      )
        throw new LylflowError(
          'EVALUATION_INVALID',
          'Required claim definition changed',
        )
      else if (
        checked.status === 'supported' &&
        !checked.supportingIds.some((id) => activeIds.has(id))
      )
        throw new LylflowError(
          'EVALUATION_INVALID',
          'Supported claim requires evidence',
        )
      else if (checked.status === 'refuted') {
        if (!checked.refutingIds.some((id) => activeIds.has(id)))
          throw new LylflowError(
            'EVALUATION_INVALID',
            'Refuted claim requires evidence',
          )
        if (refutationSupported(checked.refutingIds))
          reasons.push('Required claim refuted: ' + checked.claimId)
        else
          gaps.push(
            'Search results do not establish refutation: ' + checked.claimId,
          )
      }
    }
  }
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
      facts.comparisonCount === 0 &&
      (!coverage || coverage.comparisonComplete)
    )
      continue
    if (dimension.status === 'not_applicable') {
      if (key === 'consistency') {
        gaps.push('Consistency requires a completely checked comparison scope')
        continue
      }
      throw new LylflowError(
        'EVALUATION_INVALID',
        'Required content score is unavailable: ' + key,
      )
    }
    if (dimension.status === 'unavailable') {
      gaps.push('Required content score is unavailable: ' + key)
      continue
    }
    if (coverage && !dimension.evidenceIds.length)
      throw new LylflowError(
        'EVALUATION_INVALID',
        'Scored content requires verified evidence: ' + key,
      )
    if (
      dimension.status === 'scored' &&
      dimension.score < policy.thresholds[key]
    )
      if (refutationSupported(dimension.evidenceIds))
        reasons.push(key + ' below ' + policy.thresholds[key])
      else gaps.push('Search results do not establish a content defect: ' + key)
  }
  if (facts.sourceIntegrity.status === 'invalid')
    reasons.push('sourceIntegrity: ' + facts.sourceIntegrity.reason)
  if (facts.candidateEmpty) reasons.push('Candidate content is empty')
  for (const finding of assessment.findings)
    if (finding.code !== 'observation') {
      if (refutationSupported(finding.evidenceIds))
        reasons.push(finding.code + ': ' + finding.message)
      else
        gaps.push(
          'Search results do not establish critical refutation: ' +
            finding.code,
        )
    }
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
  else if (gaps.length)
    throw new LylflowError('EVALUATION_INCONCLUSIVE', gaps.join('; '))
  return {
    kind,
    reasons,
    annotations,
  }
}
