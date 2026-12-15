/** Host authorization binds semantic candidates to immutable reports and final file revisions. */
import { z } from 'zod'
import type { WikiPage } from '../wiki/provider.ts'
import { LylflowError } from '../error.ts'
import {
  candidateDigest,
  evaluationFingerprint,
  reportFingerprint,
  stableDigest,
} from './rules.ts'
import type { EvaluationStore } from './store.ts'
import type { EvaluationPolicy } from './policy.ts'
import type { Candidate, EvaluationInput, EvaluationReport } from './types.ts'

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
  investigationDigest: z.string().default(''),
  evidenceVersions: z
    .array(z.object({ locator: z.string(), version: z.string() }))
    .default([]),
  metadataToken: z.string().nullable().default(null),
  batchId: z.string().optional(),
})
export type AdmissionToken = z.infer<typeof AdmissionToken>
const Binding = z.object({
  digest: z.string(),
  generation: z.number().int().nonnegative(),
  reportId: z.string(),
})
const PublicationBatch = z.object({
  repoId: z.string(),
  taskId: z.string(),
  snapshotId: z.string(),
  batchId: z.string(),
  tokens: z.array(AdmissionToken).min(1),
})

/** Freshness reads run before entering the provider's project write queue. */
export interface AdmissionEvidenceTools {
  validateInvestigationEvidence(
    repoId: string,
    runId: string,
    signal: AbortSignal,
  ): Promise<{
    valid: boolean
    reason?: string
    evidenceVersions?: { locator: string; version: string }[]
  }>
}

export class EvaluationAdmission {
  constructor(
    readonly store: EvaluationStore,
    readonly currentPolicy: () => EvaluationPolicy,
    readonly evidenceTools?: (input: EvaluationInput) => AdmissionEvidenceTools,
  ) {}

  /** Check whether a Host publication intent already owns this task's exact generation.
   * @param repoId Owning project.
   * @param snapshotId Complete immutable generation identity.
   * @param taskId Original publishing task.
   * @returns Whether the validated batch intent has begun.
   */
  batchBegun(repoId: string, snapshotId: string, taskId: string): boolean {
    const id = stableDigest([repoId, snapshotId, taskId])
    const batch = this.store.readChunked(
      'evaluation-publication-batches:' + repoId,
      id,
      PublicationBatch,
    )
    if (!batch) return false
    if (
      batch.repoId !== repoId ||
      batch.taskId !== taskId ||
      batch.snapshotId !== snapshotId ||
      batch.batchId !== id
    )
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Publication batch identity differs from its project or task',
      )
    return true
  }

  /** Begin one durable publication after all targets and evidence versions were read under the snapshot lock.
   * @param repoId Owning project; every member must belong to it and one task.
   * @param snapshotId Immutable generation whose pages are being projected.
   * @param members Complete candidate, authorization and observed target set.
   * @returns Exact batch tokens retained for all resumed writes.
   */
  beginBatch(
    repoId: string,
    snapshotId: string,
    members: {
      candidate: Candidate
      token: AdmissionToken
      current: WikiPage | null
    }[],
  ): AdmissionToken[] {
    const taskId = members[0]?.token.taskId
    if (
      !taskId ||
      new Set(members.map((item) => item.token.pageId)).size !== members.length
    )
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Publication batch must contain unique project pages',
      )
    const batchId = stableDigest([repoId, snapshotId, taskId])
    const tokens = members.map(({ candidate, token }) => {
      if (
        candidate.repoId !== repoId ||
        token.repoId !== repoId ||
        token.taskId !== taskId ||
        candidate.taskId !== taskId ||
        candidate.pageId !== token.pageId ||
        candidate.candidateId !== token.candidateId ||
        candidateDigest(candidate) !== token.candidateDigest ||
        candidate.expectedDigest !== token.expectedDigest ||
        candidate.expectedGeneration !== token.expectedGeneration ||
        (token.batchId !== undefined && token.batchId !== batchId)
      )
        throw new LylflowError(
          'EVALUATION_ADMISSION',
          'Publication batch member differs from its project, candidate or task',
        )
      return AdmissionToken.parse({ ...token, batchId })
    })
    const collection = 'evaluation-publication-batches:' + repoId
    const current = this.store.readChunked(
      collection,
      batchId,
      PublicationBatch,
    )
    if (current) {
      if (
        !this.batchBegun(repoId, snapshotId, taskId) ||
        stableDigest(current.tokens) !== stableDigest(tokens)
      )
        throw new LylflowError(
          'EVALUATION_ADMISSION',
          'Publication batch tokens changed after its intent began',
        )
      for (const [index, token] of tokens.entries()) {
        this.assertReport(token)
        const observed = members[index]!.current
        const binding = this.store.records.get(
          'evaluation-bindings:' + repoId,
          token.reportId,
          z.object({
            pageId: z.string(),
            digest: z.string(),
            generation: z.number(),
          }),
        )
        if (binding) {
          const generation = observed
            ? (this.store.records.get(
                'wiki-generations',
                observed.id,
                z.number(),
              ) ?? 0)
            : null
          if (
            !observed ||
            binding.pageId !== token.pageId ||
            observed.digest !== binding.digest ||
            generation !== binding.generation
          )
            throw new LylflowError(
              'WIKI_CONFLICT',
              'Committed publication revision changed before recovery',
            )
        } else this.assertCurrent(token, observed)
      }
      return tokens
    }
    for (const member of members) {
      if (member.token.batchId !== undefined)
        throw new LylflowError(
          'EVALUATION_ADMISSION',
          'Publication token references a missing batch intent',
        )
      if (this.assertReport(member.token).schemaVersion !== 2)
        throw new LylflowError(
          'EVALUATION_ADMISSION',
          'New publication batches require active investigation reports',
        )
      this.assertCurrent(member.token, member.current)
    }
    this.store.writeChunked(collection, batchId, {
      repoId,
      taskId,
      snapshotId,
      batchId,
      tokens,
    })
    return tokens
  }

  private assertBatchToken(token: AdmissionToken): void {
    if (token.batchId === undefined) return
    const batch = this.store.readChunked(
      'evaluation-publication-batches:' + token.repoId,
      token.batchId,
      PublicationBatch,
    )
    const saved = batch?.tokens.find((item) => item.pageId === token.pageId)
    if (
      !batch ||
      batch.repoId !== token.repoId ||
      batch.taskId !== token.taskId ||
      batch.batchId !== token.batchId ||
      batch.batchId !==
        stableDigest([batch.repoId, batch.snapshotId, batch.taskId]) ||
      !saved ||
      stableDigest(saved) !== stableDigest(token)
    )
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Authorization differs from its durable publication batch',
      )
  }

  /** Grant writing only for matching content, baseline and current deployment policy.
   * @param candidate Persisted semantic candidate, including its original page revision.
   * @param reportId Accepted report from this candidate's task and project.
   * @param signal Cancels evidence freshness reads before authorization.
   * @returns Host-owned authorization; no request handler accepts tokens from clients.
   */
  async authorize(
    candidate: Candidate,
    reportId: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<AdmissionToken> {
    signal.throwIfAborted()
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
    if (report.schemaVersion !== 2)
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'New authorization requires an active investigation report',
      )
    const run = this.store.investigation(candidate.repoId, report.runId)
    const input =
      this.store.input(candidate.repoId, reportId) ??
      this.store.input(candidate.repoId, report.runId)
    if (
      !run ||
      !input ||
      run.status !== 'sufficient' ||
      run.stopReason !== 'evidence_sufficient' ||
      run.investigationDigest !== report.investigationDigest ||
      run.requestFingerprint !== report.requestFingerprint ||
      run.policyDigest !== report.policyDigest ||
      report.stopReason !== 'evidence_sufficient' ||
      stableDigest(input) !== report.inputDigest ||
      candidateDigest(input.candidate) !== report.candidateDigest ||
      input.candidate.repoId !== candidate.repoId ||
      input.candidate.taskId !== candidate.taskId ||
      input.candidate.expectedDigest !== candidate.expectedDigest ||
      input.candidate.expectedGeneration !== candidate.expectedGeneration ||
      evaluationFingerprint(input, this.currentPolicy(), report.judge) !==
        report.requestFingerprint ||
      reportFingerprint(
        report.requestFingerprint,
        report.investigationDigest,
      ) !== report.reportFingerprint
    )
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Accepted report has no matching sufficient investigation and input',
      )
    if (!this.evidenceTools)
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Evidence freshness validation is unavailable',
      )
    const metadataToken = report.ruleFacts.coverage.evidence.some(
      (item) => item.kind === 'search_wiki' && item.status === 'available',
    )
      ? this.store.records.projectCorpusToken(candidate.repoId)
      : null
    const freshness = await this.evidenceTools(
      input,
    ).validateInvestigationEvidence(candidate.repoId, report.runId, signal)
    signal.throwIfAborted()
    if (!freshness.valid)
      throw new LylflowError(
        'EVALUATION_EVIDENCE_CHANGED',
        freshness.reason ??
          'Investigation evidence changed before authorization',
      )
    if (report.policyDigest !== stableDigest(this.currentPolicy()))
      throw new LylflowError(
        'EVALUATION_POLICY',
        'Evaluation policy changed during evidence validation',
      )
    if (
      metadataToken !== null &&
      metadataToken !== this.store.records.projectCorpusToken(candidate.repoId)
    )
      throw new LylflowError(
        'EVALUATION_EVIDENCE_CHANGED',
        'Project searchable corpus changed during evidence validation',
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
      investigationDigest: report.investigationDigest,
      evidenceVersions: freshness.evidenceVersions ?? [],
      metadataToken,
    })
  }

  /** Validate a persisted intent without imposing policies changed after its commit began.
   * @param token Authorization saved inside the provider's write intent.
   * @returns Matching accepted report; missing or inconsistent records fail recovery.
   */
  assertReport(token: AdmissionToken): EvaluationReport {
    this.assertBatchToken(token)
    const report = this.store.report(token.repoId, token.reportId)
    if (
      !report ||
      report.decision.kind === 'rejected' ||
      report.candidateId !== token.candidateId ||
      report.pageId !== token.pageId ||
      report.taskId !== token.taskId ||
      report.candidateDigest !== token.candidateDigest ||
      report.policyDigest !== token.policyDigest ||
      (report.schemaVersion === 2 &&
        report.investigationDigest !== token.investigationDigest)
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
    if (token.batchId !== undefined) return
    if (token.policyDigest !== stableDigest(this.currentPolicy()))
      throw new LylflowError(
        'EVALUATION_POLICY',
        'Evaluation policy changed before commit',
      )
    if (
      token.metadataToken !== null &&
      token.metadataToken !==
        this.store.records.projectCorpusToken(token.repoId)
    )
      throw new LylflowError(
        'EVALUATION_EVIDENCE_CHANGED',
        'Project searchable corpus changed before commit',
      )
    for (const evidence of token.evidenceVersions) {
      if (!evidence.locator.startsWith('projects/repo-' + token.repoId + '/'))
        throw new LylflowError(
          'EVALUATION_ADMISSION',
          'Evidence version belongs to another project',
        )
      if (evidence.locator === token.pageId) {
        if (!current || current.digest + ':' + generation !== evidence.version)
          throw new LylflowError(
            'EVALUATION_EVIDENCE_CHANGED',
            'Selected Wiki evidence changed before commit',
          )
        continue
      }
      const metadata = this.store.records.get(
        'pages:' + token.repoId,
        evidence.locator,
        z.object({ digest: z.string(), generation: z.number().optional() }),
      )
      const evidenceGeneration =
        this.store.records.get(
          'wiki-generations',
          evidence.locator,
          z.number(),
        ) ??
        metadata?.generation ??
        0
      if (
        !metadata ||
        metadata.digest + ':' + evidenceGeneration !== evidence.version
      )
        throw new LylflowError(
          'EVALUATION_EVIDENCE_CHANGED',
          'Related Wiki evidence changed before commit',
        )
    }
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
