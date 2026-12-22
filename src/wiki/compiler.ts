/** The production compile path reads one Git commit before publishing one generation. */
import type { Git } from '../git.ts'
import type { Config } from '../config.ts'
import type { Wiki } from './provider.ts'
import { collectSources } from './source-snapshot.ts'
import { compileDisclosure } from './disclosure.ts'
import { WikiSnapshots } from './snapshots.ts'
import {
  prepareSnapshotEvaluation,
  recoverSnapshotResolution,
} from '../evaluation/snapshot.ts'
import type { SnapshotEvaluation } from '../evaluation/snapshot.ts'
import { KnowledgeResult, knowledgeSummary } from './compile.ts'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import { WikiSnapshot } from './snapshots.ts'
import { z } from 'zod'
import { AdmissionToken } from '../evaluation/admission.ts'
import type { SnapshotAdmissions } from '../evaluation/snapshot.ts'
import { candidateDigest } from '../evaluation/rules.ts'
const PublicationPlan = z.object({
  snapshotId: z.string(),
  items: z.array(
    z.object({
      pageId: z.string(),
      candidateId: z.string(),
      reportId: z.string(),
      expectedGeneration: z.number().nullable(),
      token: AdmissionToken.optional(),
    }),
  ),
})
export async function compileRepositoryWiki(
  git: Git,
  repoId: string,
  manifestPath: string,
  commit: string,
  wiki: Wiki,
  limits: Config['wikiDisclosure'],
  signal: AbortSignal,
  evaluation?: SnapshotEvaluation,
) {
  const input = await collectSources(
    git,
    commit,
    manifestPath,
    repoId,
    limits,
    signal,
  )
  const snapshots = new WikiSnapshots(wiki, limits)
  const generated = compileDisclosure(input, limits)
  const recovered = evaluation
    ? await recoverSnapshotResolution(generated, evaluation)
    : { pages: generated, rejection: undefined }
  const pages = recovered.pages
  const snapshotId = digest(
    JSON.stringify([
      1,
      repoId,
      input.commit,
      pages.map((page) => JSON.stringify(page)),
    ]),
  )
  const active = snapshots.active(repoId)
  const buildCollection = 'evaluation-snapshot-builds:' + repoId
  const Build = z.object({
    sourceCommit: z.string(),
    previousSnapshotId: z.string().nullable(),
    state: z.enum(['pending', 'rejected']),
  })
  let build = evaluation
    ? evaluation.evaluations.records.get(
        buildCollection,
        evaluation.task.id,
        Build,
      )
    : undefined
  if (evaluation && !build) {
    build = {
      sourceCommit: input.commit,
      previousSnapshotId: active?.snapshotId ?? null,
      state: 'pending',
    }
    evaluation.evaluations.records.put(
      buildCollection,
      evaluation.task.id,
      build,
    )
  }
  if (build && build.sourceCommit !== input.commit)
    throw new LylflowError(
      'EVALUATION_STORAGE',
      'Progressive recovery source commit changed',
    )
  async function abandon() {
    if (!evaluation || !build) return
    await wiki.snapshotOperation(repoId, signal, async () => {
      evaluation.evaluations.records.transaction(() => {
        evaluation.evaluations.records.put(
          buildCollection,
          evaluation.task.id,
          { ...build, state: 'rejected' },
        )
        const staged = wiki.store.get(
          'wiki-builds',
          repoId,
          z.object({
            snapshotId: z.string(),
            sourceCommit: z.string(),
            ownerTaskId: z.string().optional(),
            phase: z.string(),
          }),
        )
        if (
          staged?.ownerTaskId === evaluation.task.id &&
          staged.phase === 'stage'
        ) {
          wiki.store.put('wiki-builds', repoId, {
            ...staged,
            phase: 'rejected',
          })
          wiki.store.delete('wiki-projection', repoId)
        }
      })
    })
  }
  if (recovered.rejection || build?.state === 'rejected') {
    await abandon()
    if (active) return active
    return WikiSnapshot.parse({
      version: 1,
      snapshotId,
      repoId,
      sourceCommit: input.commit,
      createdAt: new Date().toISOString(),
      bytes: 0,
      pages: [],
    })
  }
  function finalizePublication(publication: z.infer<typeof PublicationPlan>) {
    if (!evaluation) return
    const results: KnowledgeResult[] = []
    evaluation.evaluations.transaction(() => {
      for (const item of publication.items) {
        const binding = evaluation.evaluations.records.get(
          'evaluation-bindings:' + repoId,
          item.reportId,
          z.object({
            digest: z.string(),
            generation: z.number(),
            pageId: z.string(),
          }),
        )
        const report = evaluation.evaluations.report(repoId, item.reportId)
        if (
          !binding ||
          !report ||
          binding.pageId !== item.pageId ||
          report.pageId !== item.pageId ||
          report.candidateId !== item.candidateId ||
          report.taskId !== evaluation.task.id ||
          report.decision.kind === 'rejected'
        )
          throw new LylflowError(
            'EVALUATION_ADMISSION',
            'Published page has no matching evaluation binding',
          )
        const result: KnowledgeResult = {
          pageId: item.pageId,
          candidateId: item.candidateId,
          reportId: item.reportId,
          outcome:
            binding.generation === item.expectedGeneration
              ? 'no_change'
              : report.decision.kind,
          written: { digest: binding.digest, generation: binding.generation },
        }
        results.push(result)
        evaluation.evaluations.records.put(
          'evaluation-results:' + repoId + ':' + evaluation.task.id,
          result.candidateId,
          result,
        )
        evaluation.evaluations.deleteChunked(
          'evaluation-frozen-inputs:' + repoId,
          result.candidateId,
        )
      }
    })
    evaluation.task.evidence.knowledgeSummary = knowledgeSummary(results)
  }
  if (
    active?.snapshotId === snapshotId &&
    !wiki.store.get('wiki-projection', repoId, z.boolean())
  ) {
    const publication = evaluation?.evaluations.readChunked(
      'evaluation-snapshot-plans:' + repoId,
      evaluation.task.id,
      PublicationPlan,
    )
    if (publication?.snapshotId === snapshotId) finalizePublication(publication)
    return active
  }
  if (wiki.admission && !evaluation)
    throw new LylflowError(
      'EVALUATION_ADMISSION',
      'Progressive Wiki compiler requires independent evaluation',
    )
  const savedPublication = evaluation?.evaluations.readChunked(
    'evaluation-snapshot-plans:' + repoId,
    evaluation.task.id,
    PublicationPlan,
  )
  let resumedAdmissions: SnapshotAdmissions | undefined
  if (
    evaluation &&
    savedPublication?.snapshotId === snapshotId &&
    wiki.admission?.batchBegun(repoId, snapshotId, evaluation.task.id)
  ) {
    resumedAdmissions = new Map()
    for (const item of savedPublication.items) {
      const candidate = evaluation.evaluations.candidate(
        repoId,
        item.candidateId,
      )
      const page = pages.find((page) => page.pageId === item.pageId)
      const token = item.token
      if (
        !candidate ||
        !page ||
        !token ||
        resumedAdmissions.has(page.pageId) ||
        token.repoId !== repoId ||
        token.taskId !== evaluation.task.id ||
        candidate.taskId !== evaluation.task.id ||
        candidate.pageId !== page.pageId ||
        candidate.title !== page.title ||
        candidate.body !==
          `Snapshot ${snapshotId}; source ${input.commit}.\n\n${page.body}` ||
        token.candidateId !== candidate.candidateId ||
        token.reportId !== item.reportId ||
        candidateDigest(candidate) !== token.candidateDigest ||
        candidate.expectedGeneration !== item.expectedGeneration
      )
        throw new LylflowError(
          'EVALUATION_ADMISSION',
          'Saved publication plan differs from its immutable candidates and tokens',
        )
      wiki.admission.assertReport(token)
      resumedAdmissions.set(page.pageId, { candidate, token })
    }
    if (resumedAdmissions.size !== pages.length)
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Saved publication plan does not cover every generation page',
      )
  }
  const plan = resumedAdmissions
    ? { snapshotId, admissions: resumedAdmissions, rejected: false }
    : evaluation
      ? await prepareSnapshotEvaluation(input, pages, evaluation, signal)
      : undefined
  if (plan?.rejected) {
    await abandon()
    if (active) return active
    return WikiSnapshot.parse({
      version: 1,
      snapshotId,
      repoId,
      sourceCommit: input.commit,
      createdAt: new Date().toISOString(),
      bytes: 0,
      pages: [],
    })
  }
  const publication = plan
    ? PublicationPlan.parse({
        snapshotId,
        items: [...plan.admissions.values()].map((authorization) => ({
          pageId: authorization.candidate.pageId,
          candidateId: authorization.candidate.candidateId,
          reportId: authorization.token.reportId,
          expectedGeneration: authorization.candidate.expectedGeneration,
          token: authorization.token,
        })),
      })
    : undefined
  if (evaluation && publication)
    evaluation.evaluations.writeChunked(
      'evaluation-snapshot-plans:' + repoId,
      evaluation.task.id,
      publication,
    )
  const snapshot = await snapshots.publish(
    repoId,
    input.commit,
    pages,
    signal,
    plan?.admissions,
    evaluation && build
      ? {
          previousSnapshotId: build.previousSnapshotId,
          taskId: evaluation.task.id,
          generation: z
            .number()
            .int()
            .positive()
            .optional()
            .parse(evaluation.task.evidence.githubSnapshot),
        }
      : undefined,
  )
  if (publication) finalizePublication(publication)
  return snapshot
}
