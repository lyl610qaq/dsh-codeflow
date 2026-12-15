/** JSON requests carry the editor's observed revision and retry identity. */
import { z } from 'zod'
import {
  DimensionKey,
  DimensionResult,
  EvaluationDecision,
  InvestigationState,
} from '../evaluation/types.ts'
import type { EvaluationReport } from '../evaluation/types.ts'
/** Compact, immutable scores for one evaluated candidate; no candidate or raw trace body. */
export const EvaluationSummary = z.object({
  reportId: z.string(),
  pageId: z.string(),
  taskId: z.string(),
  decision: EvaluationDecision.shape.kind,
  dimensions: z.record(DimensionKey, DimensionResult),
  reasons: z.array(z.string()),
  annotations: z.array(z.string()),
  createdAt: z.string(),
})
export type EvaluationSummary = z.infer<typeof EvaluationSummary>
/** Current file state; changing digest or generation removes inherited approval. */
export const PageEvaluation = z.object({
  status: z.enum(['unassessed', 'assessed', 'pending', 'rejected']),
  summary: EvaluationSummary.optional(),
})
export type PageEvaluation = z.infer<typeof PageEvaluation>
/** Per-task counters are independent of delivery success and retained output pages. */
export const KnowledgeSummary = z.object({
  accepted: z.number().int().nonnegative(),
  annotated: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  outcome: z.enum(['accepted', 'partial', 'rejected', 'unchanged']),
})
/** Infrastructure retry diagnostics remain distinct from a quality rejection. */
export const EvaluationRetry = z.object({
  candidateId: z.string(),
  attempts: z.number().int().nonnegative(),
  nextAt: z.number(),
  errorCode: z.string(),
})
/** Candidate investigation status never replaces the published page's quality result. */
export const EvaluationInvestigation = InvestigationState.pick({
  runId: true,
  status: true,
  stopReason: true,
  usage: true,
})
  .partial({ usage: true })
  .extend({ candidateId: z.string() })
/**
 * Project only report fields used in existing page and task detail views.
 * @param report Persisted report for the selected project.
 * @returns Seven dimensions and the persisted admission decision.
 */
export function evaluationSummary(report: EvaluationReport): EvaluationSummary {
  return {
    reportId: report.reportId,
    pageId: report.pageId,
    taskId: report.taskId,
    decision: report.decision.kind,
    dimensions: report.assessment.dimensions,
    reasons: report.decision.reasons,
    annotations: report.decision.annotations,
    createdAt: report.createdAt,
  }
}
export const Revision = z.object({
  expectedDigest: z.string().nullable(),
  operationId: z.string().min(1).max(128),
})
export const SaveDocument = Revision.extend({
  path: z.string().min(1),
  text: z.string(),
})
export const ResolveConflict = Revision.extend({
  candidateId: z.string(),
  decision: z.object({
    kind: z.enum(['accept', 'merge', 'reject']),
    text: z.string().optional(),
    reason: z.string().optional(),
  }),
})
