/** Model-visible citation choices must agree with investigation and admission checks. */
import type { EvaluationInput, EvidenceObservation } from './types.ts'

/** Return the fixed identifiers allowed for descriptive and process citations. */
export function initialCitationIds(input: EvaluationInput): string[] {
  return [
    input.candidate.candidateId,
    ...input.sources.map((source) => source.ref.id),
    ...input.related.map((page) => page.pageId),
    ...(input.previous ? [input.previous.pageId] : []),
    ...input.toolTraceIds,
    ...input.retrievalIds,
  ]
}

/** A continuation or a failed read is useful for planning but cannot support a finding. */
export function isCitable(item: EvidenceObservation): boolean {
  return item.status === 'available' && item.complete
}

/** Project tool results without changing the durable observation or its pagination handle. */
export function judgeObservation(item: EvidenceObservation) {
  const { evidenceId, ...details } = item
  return isCitable(item)
    ? { citable: true, evidenceId, ...details }
    : { citable: false, ...details }
}
