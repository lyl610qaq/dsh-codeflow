/** Host authorization binds semantic candidates to immutable reports and final file revisions. */
import { z } from 'zod'
import type { WikiPage } from '../wiki/provider.ts'
import { LylflowError } from '../error.ts'
import { candidateDigest, stableDigest } from './rules.ts'
import type { EvaluationStore } from './store.ts'
import type { EvaluationPolicy } from './policy.ts'
import type { Candidate, EvaluationReport } from './types.ts'

export const AdmissionToken = z.object({
  repoId: z.string(),
  taskId: z.string(),
  pageId: z.string(),
  candidateId: z.string(),
  candidateDigest: z.string(),
  reportId: z.string(),
  policyDigest: z.string(),
  expectedDigest: z.string().nullable(),
  expectedGeneration: z.number().int().nonnegative().nullable(),
})
export type AdmissionToken = z.infer<typeof AdmissionToken>
const Binding = z.object({
  digest: z.string(),
  generation: z.number().int().nonnegative(),
  reportId: z.string(),
})

export class EvaluationAdmission {
  constructor(
    readonly store: EvaluationStore,
    readonly currentPolicy: () => EvaluationPolicy,
  ) {}

  /** Grant writing only for matching content, baseline and current deployment policy.
   * @param candidate Persisted semantic candidate, including its original page revision.
   * @param reportId Accepted report from this candidate's task and project.
   * @returns Host-owned authorization; no request handler accepts tokens from clients.
   */
  authorize(candidate: Candidate, reportId: string): AdmissionToken {
    const report = this.store.report(candidate.repoId, reportId)
    const saved = this.store.candidate(candidate.repoId, candidate.candidateId)
    if (
      !report ||
      !saved ||
      report.decision.kind === 'rejected' ||
      report.taskId !== candidate.taskId ||
      report.candidateId !== candidate.candidateId ||
      report.pageId !== candidate.pageId ||
      candidateDigest(candidate) !== report.candidateDigest ||
      candidateDigest(saved) !== report.candidateDigest ||
      saved.expectedDigest !== candidate.expectedDigest ||
      saved.expectedGeneration !== candidate.expectedGeneration
    )
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Candidate has no matching accepted report',
      )
    if (report.policyDigest !== stableDigest(this.currentPolicy()))
      throw new LylflowError(
        'EVALUATION_POLICY',
        'Evaluation policy changed; evaluate this candidate again',
      )
    return AdmissionToken.parse({
      repoId: candidate.repoId,
      taskId: candidate.taskId,
      pageId: candidate.pageId,
      candidateId: candidate.candidateId,
      candidateDigest: report.candidateDigest,
      reportId,
      policyDigest: report.policyDigest,
      expectedDigest: candidate.expectedDigest,
      expectedGeneration: candidate.expectedGeneration,
    })
  }

  /** Validate a persisted intent without imposing policies changed after its commit began.
   * @param token Authorization saved inside the provider's write intent.
   * @returns Matching accepted report; missing or inconsistent records fail recovery.
   */
  assertReport(token: AdmissionToken): EvaluationReport {
    const report = this.store.report(token.repoId, token.reportId)
    if (
      !report ||
      report.decision.kind === 'rejected' ||
      report.candidateId !== token.candidateId ||
      report.pageId !== token.pageId ||
      report.taskId !== token.taskId ||
      report.candidateDigest !== token.candidateDigest ||
      report.policyDigest !== token.policyDigest
    )
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Write intent has no matching accepted report',
      )
    const candidate = this.store.candidate(token.repoId, token.candidateId)
    if (
      !candidate ||
      candidate.expectedDigest !== token.expectedDigest ||
      candidate.expectedGeneration !== token.expectedGeneration ||
      candidateDigest(candidate) !== token.candidateDigest
    )
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Write intent candidate differs from its evaluation',
      )
    return report
  }

  /** Check the live target revision while the provider owns its write serialization.
   * @param token Uncommitted Host authorization.
   * @param current Actual target file, or null for a new page.
   */
  assertCurrent(token: AdmissionToken, current: WikiPage | null): void {
    this.assertReport(token)
    if (token.policyDigest !== stableDigest(this.currentPolicy()))
      throw new LylflowError(
        'EVALUATION_POLICY',
        'Evaluation policy changed before commit',
      )
    const generation = current
      ? (this.store.records.get('wiki-generations', current.id, z.number()) ??
        0)
      : null
    if (
      (current?.digest ?? null) !== token.expectedDigest ||
      generation !== token.expectedGeneration
    )
      throw new LylflowError(
        'WIKI_CONFLICT',
        'Wiki baseline changed after evaluation',
      )
  }

  /** Bind only inside the provider commit transaction, including recovered commits.
   * @param token Persisted authorization for the committed semantic content.
   * @param written Exact final file digest and provider generation.
   */
  bind(
    token: AdmissionToken,
    written: { digest: string; generation: number },
  ): void {
    this.assertReport(token)
    this.store.records.put(
      'evaluation-page-reports:' +
        token.repoId +
        ':' +
        stableDigest(token.pageId),
      written.digest + ':' + written.generation + ':' + token.reportId,
      { ...written, reportId: token.reportId },
    )
    this.store.records.put(
      'evaluation-bindings:' + token.repoId,
      token.reportId,
      { ...written, pageId: token.pageId },
    )
  }

  /** Find an accepted report associated with an exact current or historical revision.
   * @param repoId Owning configured project.
   * @param pageId Project-scoped page identifier.
   * @param digest Complete file digest, including generated metadata.
   * @param generation Provider generation; restoring the same bytes creates a new version.
   * @returns Matching report, or undefined for an unassessed revision.
   */
  currentReport(
    repoId: string,
    pageId: string,
    digest: string,
    generation: number,
  ): EvaluationReport | undefined {
    const collection =
      'evaluation-page-reports:' + repoId + ':' + stableDigest(pageId)
    const prefix = digest + ':' + generation + ':'
    const rows = this.store.records.page(
      collection,
      prefix,
      1,
      this.store.records.maxRecordBytes,
    )
    const row = rows[0]
    if (!row?.id.startsWith(prefix)) return undefined
    const binding = Binding.parse(row.value)
    if (binding.digest !== digest || binding.generation !== generation)
      return undefined
    return this.store.report(repoId, binding.reportId)
  }
}
