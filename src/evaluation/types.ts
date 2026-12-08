/** Versioned evidence, scoring and report records validated at JSON and storage reads. */
import { z } from 'zod'

const identity = z.string().min(1)
const count = z.number().int().nonnegative()
const score = z.number().finite().min(0).max(100)
const fraction = z.number().finite().min(0).max(1)

export const CandidateId = identity.brand<'EvaluationCandidateId'>()
export type CandidateId = z.infer<typeof CandidateId>
export const AttemptId = identity.brand<'EvaluationAttemptId'>()
export type AttemptId = z.infer<typeof AttemptId>
export const ReportId = identity.brand<'EvaluationReportId'>()
export type ReportId = z.infer<typeof ReportId>

export const DimensionKey = z.enum([
  'toolAccuracy',
  'resultQuality',
  'contentDifference',
  'sourceCredibility',
  'completeness',
  'consistency',
  'retrievalQuality',
])
export type DimensionKey = z.infer<typeof DimensionKey>

export const DimensionResult = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('scored'),
    score,
    reason: identity,
    evidenceIds: z.array(identity),
  }),
  z.object({
    status: z.enum(['unavailable', 'not_applicable']),
    score: z.null(),
    reason: identity,
    evidenceIds: z.array(identity),
  }),
])
export type DimensionResult = z.infer<typeof DimensionResult>

export const SourceRef = z.object({
  id: identity,
  kind: z.enum(['raw', 'commit', 'wiki']),
  locator: identity,
  digest: identity,
})
export type SourceRef = z.infer<typeof SourceRef>

export const Candidate = z.object({
  candidateId: CandidateId,
  repoId: identity,
  taskId: identity,
  pageId: identity,
  title: identity,
  body: z.string(),
  sourceRefs: z.array(SourceRef),
  expectedDigest: identity.nullable(),
  expectedGeneration: count.nullable(),
})
export type Candidate = z.infer<typeof Candidate>

export const PageSnapshot = z.object({
  pageId: identity,
  title: identity,
  body: z.string(),
  digest: identity,
  generation: count,
})
export type PageSnapshot = z.infer<typeof PageSnapshot>

export const EvidenceCoverage = z.object({
  status: z.enum(['complete', 'partial', 'unavailable', 'not_applicable']),
  reason: identity,
})
export type EvidenceCoverage = z.infer<typeof EvidenceCoverage>

export const EvaluationInput = z.object({
  candidate: Candidate,
  attemptId: AttemptId,
  baselineSha: identity.nullable(),
  sources: z.array(z.object({ ref: SourceRef, body: z.string() })),
  rules: z.object({ body: z.string(), digest: identity }),
  previous: PageSnapshot.nullable(),
  related: z.array(PageSnapshot),
  toolTraceIds: z.array(identity),
  retrievalIds: z.array(identity),
  evidenceDigest: identity,
  evidenceRecords: z
    .array(
      z.object({
        id: identity,
        kind: z.enum(['tool', 'retrieval']),
        body: z.string(),
      }),
    )
    .default([]),
  coverage: z.object({
    toolTrace: EvidenceCoverage,
    retrieval: EvidenceCoverage,
  }),
  rubricVersion: z.literal(1),
})
export type EvaluationInput = z.infer<typeof EvaluationInput>

export const JudgeIdentity = z.object({ provider: identity, model: identity })
export type JudgeIdentity = z.infer<typeof JudgeIdentity>

export const LineDifference = z.object({
  added: count,
  removed: count,
  ratio: score,
  identical: z.boolean(),
})
export type LineDifference = z.infer<typeof LineDifference>

export const RuleFacts = z.object({
  sourceIntegrity: z.object({
    status: z.enum(['valid', 'invalid', 'unavailable']),
    reason: identity,
    evidenceIds: z.array(identity),
  }),
  candidateEmpty: z.boolean(),
  difference: LineDifference,
  comparisonCount: count,
  toolAccuracy: z.object({
    correct: count,
    incorrect: count,
    unassessable: count,
    total: count,
    score: score.nullable(),
    coverage: fraction.nullable(),
  }),
  retrieval: z.object({
    precision: fraction.nullable(),
    recall: fraction.nullable(),
  }),
})
export type RuleFacts = z.infer<typeof RuleFacts>

export const ToolCallAssessment = z.object({
  callId: identity,
  judgment: z.enum(['correct', 'incorrect', 'unassessable']),
  reason: identity,
  evidenceIds: z.array(identity),
})
export type ToolCallAssessment = z.infer<typeof ToolCallAssessment>

export const JudgeFinding = z.object({
  code: z.enum([
    'core_contradiction',
    'missing_critical_citation',
    'observation',
  ]),
  message: identity,
  evidenceIds: z.array(identity),
})
export type JudgeFinding = z.infer<typeof JudgeFinding>

export const JudgeAssessment = z.object({
  dimensions: z.object({
    toolAccuracy: DimensionResult,
    resultQuality: DimensionResult,
    contentDifference: DimensionResult,
    sourceCredibility: DimensionResult,
    completeness: DimensionResult,
    consistency: DimensionResult,
    retrievalQuality: DimensionResult,
  }),
  toolCalls: z.array(ToolCallAssessment),
  change: z.object({
    kind: z.enum(['addition', 'correction', 'replacement', 'duplicate']),
    effectiveIncrement: z.string(),
    evidenceIds: z.array(identity),
  }),
  findings: z.array(JudgeFinding),
})
export type JudgeAssessment = z.infer<typeof JudgeAssessment>

export const EvaluationDecision = z.object({
  kind: z.enum(['accepted', 'accepted_with_annotations', 'rejected']),
  reasons: z.array(identity),
  annotations: z.array(identity),
})
export type EvaluationDecision = z.infer<typeof EvaluationDecision>

export const EvaluationReport = z.object({
  schemaVersion: z.literal(1),
  reportId: ReportId,
  candidateId: CandidateId,
  repoId: identity,
  taskId: identity,
  pageId: identity,
  attemptId: AttemptId,
  inputDigest: identity,
  policyDigest: identity,
  fingerprint: identity,
  candidateDigest: identity,
  judge: JudgeIdentity,
  ruleFacts: RuleFacts,
  assessment: JudgeAssessment,
  decision: EvaluationDecision,
  createdAt: z.iso.datetime(),
})
export type EvaluationReport = z.infer<typeof EvaluationReport>

/** Persistence readers use these explicit schema aliases with the same inferred records. */
export const CandidateSchema = Candidate
export const EvaluationInputSchema = EvaluationInput
export const EvaluationReportSchema = EvaluationReport
