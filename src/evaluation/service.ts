/** Host-computed facts, immutable Judge reports and bounded assessment execution. */
import { z } from 'zod'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import { decideEvaluation } from './policy.ts'
import type { EvaluationPolicy } from './policy.ts'
import {
  candidateDigest,
  computeLineDifference,
  evaluationFingerprint,
  stableDigest,
} from './rules.ts'
import {
  EvaluationInput,
  EvaluationReport,
  ReportId,
  RuleFacts,
} from './types.ts'
import type { JudgeAssessment } from './types.ts'
import type { EvaluationStore } from './store.ts'
import { validateJudgeAssessment } from './judge.ts'
import type { JudgePort } from './judge.ts'
import { ToolTraceCallSchema } from './trace.ts'
import {
  RetrievalSnapshot,
  RetrievalReference,
  measureRetrieval,
} from './retrieval.ts'

const RetrievalEvidence = z.object({
  snapshot: RetrievalSnapshot,
  reference: RetrievalReference.optional(),
})

function hasCandidateContent(input: EvaluationInput): boolean {
  let body = input.candidate.body.replace(/\r\n?/g, '\n').trimEnd()
  for (const ref of input.candidate.sourceRefs) {
    const footer = '\n\nSource ' + ref.locator
    if (body.endsWith(footer)) body = body.slice(0, -footer.length).trimEnd()
  }
  const snapshot =
    /^Snapshot [a-f0-9]{64}; source ([a-f0-9]{40,64})\.(?:\n\n|$)/.exec(body)
  if (
    snapshot &&
    input.candidate.sourceRefs.some(
      (ref) =>
        ref.kind === 'commit' && ref.locator.startsWith(snapshot[1] + ':'),
    )
  )
    body = body.slice(snapshot[0].length)
  return body.trim().length > 0
}

/** Recompute facts only from the frozen input and matched per-call semantic judgments.
 * @param input Complete candidate and immutable evidence bodies.
 * @param assessment Judge judgments, with stable trace IDs as call identities.
 * @returns Deterministic source, difference, tool and reference metrics.
 */
export function computeRuleFacts(
  input: EvaluationInput,
  assessment: JudgeAssessment,
): RuleFacts {
  const invalidSources = input.candidate.sourceRefs.filter((ref) => {
    const source = input.sources.find((item) => item.ref.id === ref.id)
    return (
      !source ||
      stableDigest(source.ref) !== stableDigest(ref) ||
      digest(source.body) !== ref.digest
    )
  })
  const calls = new Map<string, z.infer<typeof ToolTraceCallSchema>>()
  const retrievals: ReturnType<typeof measureRetrieval>[] = []
  for (const record of input.evidenceRecords) {
    let json: unknown
    try {
      json = JSON.parse(record.body)
    } catch (error) {
      throw new LylflowError(
        'EVALUATION_INVALID',
        'Captured process evidence is not valid JSON',
        { cause: error },
      )
    }
    if (record.kind === 'tool') {
      const call = ToolTraceCallSchema.parse(json)
      if (
        call.id !== record.id ||
        call.scope.repoId !== input.candidate.repoId ||
        call.scope.taskId !== input.candidate.taskId
      )
        throw new LylflowError(
          'EVALUATION_INVALID',
          'Tool evidence belongs to another input',
        )
      if (
        call.scope.phase !== 'judge' &&
        input.toolTraceIds.includes(record.id)
      )
        calls.set(record.id, call)
    } else {
      const evidence = RetrievalEvidence.parse(json)
      if (evidence.snapshot.repoId !== input.candidate.repoId)
        throw new LylflowError(
          'EVALUATION_INVALID',
          'Retrieval evidence belongs to another project',
        )
      if (
        evidence.snapshot.purpose === 'requirement' &&
        input.retrievalIds.includes(record.id)
      )
        retrievals.push(measureRetrieval(evidence.snapshot, evidence.reference))
    }
  }
  const judgments = new Map<string, JudgeAssessment['toolCalls'][number]>()
  const duplicates = new Set<string>()
  for (const judgment of assessment.toolCalls) {
    if (judgments.has(judgment.callId)) duplicates.add(judgment.callId)
    judgments.set(judgment.callId, judgment)
  }
  let correct = 0
  let incorrect = 0
  let unassessable = 0
  for (const [id, call] of calls) {
    const judgment = judgments.get(id)
    if (
      duplicates.has(id) ||
      call.status === 'pending' ||
      call.status === 'unknown' ||
      !judgment ||
      judgment.judgment === 'unassessable'
    )
      unassessable++
    else if (judgment.judgment === 'correct') correct++
    else incorrect++
  }
  const assessed = correct + incorrect
  const total = new Set(input.toolTraceIds).size
  unassessable += total - calls.size
  function mean(key: 'precision' | 'recall'): number | null {
    if (!retrievals.length || retrievals.some((value) => value[key] === null))
      return null
    return (
      retrievals.reduce((sum, value) => sum + value[key]!, 0) /
      retrievals.length
    )
  }
  let sourceReason = 'Core source identities and digests verified'
  if (!input.candidate.sourceRefs.length)
    sourceReason = 'Candidate has no supporting source references'
  if (invalidSources.length)
    sourceReason = 'Core source identity or digest does not match'
  return RuleFacts.parse({
    sourceIntegrity: {
      status:
        invalidSources.length || !input.candidate.sourceRefs.length
          ? 'invalid'
          : 'valid',
      reason: sourceReason,
      evidenceIds: invalidSources.length
        ? invalidSources.map((source) => source.id)
        : input.candidate.sourceRefs.map((source) => source.id),
    },
    candidateEmpty: !hasCandidateContent(input),
    difference: computeLineDifference(
      input.previous?.body ?? null,
      input.candidate.body,
    ),
    comparisonCount: input.related.length + (input.previous ? 1 : 0),
    toolAccuracy: {
      correct,
      incorrect,
      unassessable,
      total,
      score: assessed ? (100 * correct) / assessed : null,
      coverage: total ? assessed / total : null,
    },
    retrieval: { precision: mean('precision'), recall: mean('recall') },
  })
}

/** Persist evidence before assessment and finalize exactly one report for each immutable fingerprint. */
export class EvaluationService {
  private readonly inflight = new Map<string, Promise<EvaluationReport>>()
  constructor(
    readonly store: EvaluationStore,
    readonly policy: EvaluationPolicy,
    readonly judge: JudgePort,
  ) {}

  /** Assess one immutable snapshot without internal infrastructure retries.
   * @param input Complete evidence; oversized core content fails before Judge execution.
   * @param signal Cancels the owned assessment and its Session resources.
   * @returns Existing or newly persisted admission report.
   */
  async evaluate(
    input: EvaluationInput,
    signal: AbortSignal,
  ): Promise<EvaluationReport> {
    signal.throwIfAborted()
    const parsed = EvaluationInput.safeParse(input)
    if (!parsed.success)
      throw new LylflowError(
        'EVALUATION_INVALID',
        'Evaluation input is invalid',
        { cause: parsed.error },
      )
    if (Buffer.byteLength(JSON.stringify(parsed.data)) > this.policy.inputBytes)
      throw new LylflowError(
        'EVALUATION_INPUT_LIMIT',
        'Evaluation input exceeds its byte budget',
      )
    const fingerprint = evaluationFingerprint(
      parsed.data,
      this.policy,
      this.judge.identity,
    )
    const existing = this.store.report(input.candidate.repoId, fingerprint)
    if (existing) return existing
    const pending = this.inflight.get(fingerprint)
    if (pending) return pending
    const operation = this.assess(parsed.data, fingerprint, signal)
    this.inflight.set(fingerprint, operation)
    try {
      return await operation
    } finally {
      this.inflight.delete(fingerprint)
    }
  }

  private async assess(
    input: EvaluationInput,
    fingerprint: string,
    signal: AbortSignal,
  ): Promise<EvaluationReport> {
    const reportId = ReportId.parse(fingerprint)
    this.store.transaction(() => {
      this.store.saveInput(reportId, input)
      this.store.records.put(
        'evaluation-identities:' + input.candidate.repoId,
        reportId,
        this.judge.identity,
      )
    })
    const timeout = new AbortController()
    const combined = AbortSignal.any([signal, timeout.signal])
    const timer = setTimeout(
      () =>
        timeout.abort(
          new LylflowError(
            'EVALUATION_TIMEOUT',
            'Judge exceeded the configured timeout',
          ),
        ),
      this.policy.timeoutMs,
    )
    try {
      const assessment = validateJudgeAssessment(
        await this.judge.assess(input, combined),
        input,
      )
      combined.throwIfAborted()
      const facts = computeRuleFacts(input, assessment)
      assessment.dimensions.contentDifference = {
        status: 'scored',
        score: facts.difference.ratio,
        reason: 'Host-computed changed-line percentage; descriptive only',
        evidenceIds: [
          input.candidate.candidateId,
          ...(input.previous ? [input.previous.pageId] : []),
        ],
      }
      const tool = assessment.dimensions.toolAccuracy
      if (facts.toolAccuracy.score !== null) {
        assessment.dimensions.toolAccuracy = {
          status: 'scored',
          score: facts.toolAccuracy.score,
          reason:
            'Correct / assessable captured calls; coverage ' +
            String(facts.toolAccuracy.coverage),
          evidenceIds: input.toolTraceIds,
        }
      } else {
        assessment.dimensions.toolAccuracy = {
          status:
            input.coverage.toolTrace.status === 'not_applicable'
              ? 'not_applicable'
              : 'unavailable',
          score: null,
          reason:
            tool.status === 'unavailable'
              ? tool.reason
              : input.coverage.toolTrace.reason,
          evidenceIds: input.toolTraceIds,
        }
      }
      if (
        input.coverage.retrieval.status === 'unavailable' ||
        input.coverage.retrieval.status === 'not_applicable' ||
        !input.evidenceRecords.some(
          (record) =>
            record.kind === 'retrieval' &&
            input.retrievalIds.includes(record.id),
        )
      )
        assessment.dimensions.retrievalQuality = {
          status:
            input.coverage.retrieval.status === 'not_applicable'
              ? 'not_applicable'
              : 'unavailable',
          score: null,
          reason: input.coverage.retrieval.reason,
          evidenceIds: input.retrievalIds,
        }
      const decision = decideEvaluation(facts, assessment, this.policy)
      for (const [key, coverage] of Object.entries(input.coverage))
        if (coverage.status === 'partial')
          decision.annotations.push(key + ' partial: ' + coverage.reason)
      if (decision.kind === 'accepted' && decision.annotations.length)
        decision.kind = 'accepted_with_annotations'
      const report = EvaluationReport.parse({
        schemaVersion: 1,
        reportId,
        candidateId: input.candidate.candidateId,
        repoId: input.candidate.repoId,
        taskId: input.candidate.taskId,
        pageId: input.candidate.pageId,
        attemptId: input.attemptId,
        inputDigest: stableDigest(input),
        policyDigest: stableDigest(this.policy),
        fingerprint,
        candidateDigest: candidateDigest(input.candidate),
        judge: this.judge.identity,
        ruleFacts: facts,
        assessment,
        decision,
        createdAt: new Date().toISOString(),
      })
      if (Buffer.byteLength(JSON.stringify(report)) > this.policy.reportBytes)
        throw new LylflowError(
          'EVALUATION_REPORT_LIMIT',
          'Final evaluation report exceeds its byte budget',
        )
      if (report.decision.kind === 'rejected')
        this.store.rejectCandidate(report)
      else this.store.saveReport(report)
      return report
    } catch (error) {
      if (combined.aborted) throw combined.reason
      if (error instanceof LylflowError) throw error
      throw new LylflowError(
        'EVALUATION_INFRA',
        'Judge assessment could not be completed',
        { cause: error },
      )
    } finally {
      clearTimeout(timer)
    }
  }
}
