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

/** Host-authorized checks accept opaque grants instead of model-supplied paths or commands. */
export const CheckRequest = z.object({
  checkId: identity,
  claimId: identity,
  reason: identity,
  kind: z.enum([
    'read_source',
    'read_repository',
    'read_wiki',
    'search_wiki',
    'read_trace',
    'read_retrieval',
    'run_verification',
  ]),
  handle: identity,
  query: identity.optional(),
  cursor: identity.optional(),
})
export type CheckRequest = z.infer<typeof CheckRequest>

/** A grant fixes project, version and readable scope before the Judge receives it. */
export const EvidenceHandle = z.object({
  handle: identity,
  repoId: identity,
  kind: CheckRequest.shape.kind,
  version: identity,
  locator: identity,
  digest: identity.optional(),
  complete: z.boolean(),
  taskId: identity.optional(),
  attemptId: identity.optional(),
})
export type EvidenceHandle = z.infer<typeof EvidenceHandle>

/** Host-issued observations distinguish a complete check from an unavailable or partial read. */
export const EvidenceObservation = z.object({
  evidenceId: identity,
  checkId: identity,
  repoId: identity,
  locator: identity,
  digest: identity,
  kind: CheckRequest.shape.kind,
  version: identity,
  observedAt: z.iso.datetime(),
  status: z.enum(['available', 'unavailable']),
  excerpt: z.string(),
  contentRef: identity.optional(),
  complete: z.boolean(),
  errorCode: identity.optional(),
  comparisonScope: z
    .object({
      pageIds: z.array(identity),
      complete: z.boolean(),
      emptyProject: z.boolean(),
    })
    .optional(),
})
export type EvidenceObservation = z.infer<typeof EvidenceObservation>

/** Required claims remain visible when a conclusive refutation ends an investigation early. */
export const ClaimCheck = z.object({
  claimId: identity,
  text: identity,
  dimensions: z.array(DimensionKey).min(1),
  required: z.boolean(),
  status: z.enum(['supported', 'refuted', 'unresolved']),
  supportingIds: z.array(identity),
  refutingIds: z.array(identity),
  reason: identity,
})
export type ClaimCheck = z.infer<typeof ClaimCheck>

/** Counts are cumulative across automatic retries for one candidate and policy. */
export const InvestigationUsage = z.object({
  calls: count,
  rounds: count,
  evidenceBytes: count,
  verificationRuns: count,
  elapsedMs: count,
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
})
export type InvestigationUsage = z.infer<typeof InvestigationUsage>

export const InvestigationStopReason = z.enum([
  'evidence_sufficient',
  'quality_refuted',
  'budget_exhausted',
  'evidence_unavailable',
  'infra_error',
  'cancelled',
])
export type InvestigationStopReason = z.infer<typeof InvestigationStopReason>

/** Durable investigation state survives cancellation, unavailable evidence and Host restarts. */
export const InvestigationState = z.object({
  runId: identity,
  requestFingerprint: identity,
  policyDigest: identity,
  status: z.enum([
    'planned',
    'checking',
    'synthesizing',
    'sufficient',
    'inconclusive',
    'failed',
  ]),
  checks: z.array(ClaimCheck),
  evidenceIds: z.array(identity),
  usage: InvestigationUsage,
  stopReason: InvestigationStopReason.optional(),
  investigationDigest: identity.optional(),
})
export type InvestigationState = z.infer<typeof InvestigationState>

/** A started call reserves its budget before external work begins; unknown never means success. */
export const CheckExecution = z.object({
  runId: identity,
  request: CheckRequest,
  round: count,
  state: z.enum(['started', 'finished', 'unknown']),
  evidenceId: identity.optional(),
  verificationHandle: identity.optional(),
})
export type CheckExecution = z.infer<typeof CheckExecution>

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
  runId: identity.optional(),
  requiredChecks: z.array(ClaimCheck).default([]),
  evidenceHandles: z.array(EvidenceHandle).default([]),
  coverage: z.object({
    toolTrace: EvidenceCoverage,
    retrieval: EvidenceCoverage,
  }),
  rubricVersion: z.literal(1),
})
export type EvaluationInput = z.infer<typeof EvaluationInput>

export const JudgeIdentity = z.object({
  provider: identity,
  model: identity,
  reasoningEffort: identity.optional(),
})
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
  coverage: z
    .object({
      requiredChecks: z.array(ClaimCheck),
      evidence: z.array(EvidenceObservation),
      comparisonComplete: z.boolean(),
      initialEvidenceIds: z.array(identity).default([]),
    })
    .optional(),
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
  checks: z.array(ClaimCheck).default([]),
})
export type JudgeAssessment = z.infer<typeof JudgeAssessment>

export const EvaluationDecision = z.object({
  kind: z.enum(['accepted', 'accepted_with_annotations', 'rejected']),
  reasons: z.array(identity),
  annotations: z.array(identity),
})
export type EvaluationDecision = z.infer<typeof EvaluationDecision>

export const LegacyEvaluationReport = z.object({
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
/** Active reports bind the final evidence ledger as well as the original request. */
export const ActiveEvaluationReport = LegacyEvaluationReport.extend({
  schemaVersion: z.literal(2),
  requestFingerprint: identity,
  reportFingerprint: identity,
  investigationDigest: identity,
  runId: identity,
  usage: InvestigationUsage,
  stopReason: z.enum(['evidence_sufficient', 'quality_refuted']),
  ruleFacts: RuleFacts.extend({ coverage: RuleFacts.shape.coverage.unwrap() }),
})
export type ActiveEvaluationReport = z.infer<typeof ActiveEvaluationReport>
export const EvaluationReport = z.discriminatedUnion('schemaVersion', [
  LegacyEvaluationReport,
  ActiveEvaluationReport,
])
export type EvaluationReport = z.infer<typeof EvaluationReport>

/** Persistence readers use these explicit schema aliases with the same inferred records. */
export const CandidateSchema = Candidate
export const EvaluationInputSchema = EvaluationInput
export const EvaluationReportSchema = EvaluationReport
