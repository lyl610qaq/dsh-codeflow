/** Assess complete progressive generations before reserving files or taking the project lock. */
import { z } from 'zod'
import type { CollectedSources } from '../wiki/source-snapshot.ts'
import type { DisclosurePage } from '../wiki/disclosure.ts'
import type { Task } from '../store.ts'
import type { Config } from '../config.ts'
import type { Wiki } from '../wiki/provider.ts'
import { WikiIndex } from '../wiki/vector-index.ts'
import type { EvaluationStore } from './store.ts'
import type { JudgePort } from './judge.ts'
import { Candidate } from './types.ts'
import type { AdmissionToken } from './admission.ts'
import { EvaluationService } from './service.ts'
import { createTaskEvidenceTools } from './evidence-tools.ts'
import { buildEvaluationInput } from './input.ts'
import { stableDigest } from './rules.ts'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import { KnowledgeResult, knowledgeSummary } from '../wiki/compile.ts'

export type SnapshotAdmissions = Map<
  string,
  { candidate: Candidate; token: AdmissionToken }
>
export interface SnapshotEvaluation {
  task: Task
  config: Config
  wiki: Wiki
  index: WikiIndex
  evaluations: EvaluationStore
  judge: JudgePort
  commandPort?: import('../verify.ts').CommandPort
}

const PageOverride = z.object({
  operationId: z.string(),
  title: z.string(),
  body: z.string(),
})
const CompletedResolution = z.object({
  repoId: z.string(),
  taskId: z.string(),
  pageId: z.string(),
  originalCandidateId: z.string(),
  state: z.literal('completed'),
  result: KnowledgeResult,
})

/** Freeze an admitted conflict selection into the next complete immutable generation.
 * @param pages Generated pages from the task's fixed source commit.
 * @param deps Task-scoped evaluation and provider services.
 * @returns Selected page overrides, or the terminal rejection of this generation.
 */
export async function recoverSnapshotResolution(
  pages: DisclosurePage[],
  deps: SnapshotEvaluation,
) {
  const { task, evaluations, wiki } = deps
  const collection =
    'evaluation-snapshot-overrides:' + task.target.repoId + ':' + task.id
  const operationId = z
    .string()
    .optional()
    .parse(task.evidence.evaluatedResolution)
  if (operationId) {
    const resolution = evaluations.readChunked(
      'evaluation-resolutions:' + task.target.repoId,
      operationId,
      CompletedResolution,
    )
    if (
      !resolution ||
      resolution.repoId !== task.target.repoId ||
      resolution.taskId !== task.id ||
      !pages.some((page) => page.pageId === resolution.pageId)
    )
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Progressive conflict resolution differs from the fixed generation',
      )
    if (resolution.result.outcome === 'rejected')
      return { pages, rejection: resolution.result }
    const saved = evaluations.readChunked(
      collection,
      resolution.pageId,
      PageOverride,
    )
    if (saved?.operationId !== operationId) {
      const current = await wiki.read(resolution.pageId, true)
      const written = resolution.result.written
      if (
        !current ||
        !written ||
        current.digest !== written.digest ||
        evaluations.records.get(
          'wiki-generations',
          resolution.pageId,
          z.number(),
        ) !== written.generation
      )
        throw new LylflowError(
          'WIKI_CONFLICT',
          'Resolved progressive page changed before generation recovery',
        )
      const original = evaluations.candidate(
        task.target.repoId,
        resolution.originalCandidateId,
      )
      const prefix =
        /^Snapshot [a-f0-9]{64}; source [a-f0-9]{40,64}\.\n\n/.exec(
          original?.body ?? '',
        )?.[0]
      const body =
        prefix && current.body.startsWith(prefix)
          ? current.body.slice(prefix.length)
          : current.body
      evaluations.writeChunked(collection, resolution.pageId, {
        operationId,
        title: current.title,
        body,
      })
    }
  }
  return {
    pages: pages.map((page) => {
      const selected = evaluations.readChunked(
        collection,
        page.pageId,
        PageOverride,
      )
      return selected
        ? { ...page, title: selected.title, body: selected.body }
        : page
    }),
    rejection: undefined,
  }
}

export async function prepareSnapshotEvaluation(
  input: CollectedSources,
  pages: DisclosurePage[],
  deps: SnapshotEvaluation,
  signal: AbortSignal,
) {
  const { task, config, wiki, index, evaluations, judge } = deps
  task.evidence.importCommit = input.commit
  if (!wiki.admission || !input.manifestSource)
    throw new LylflowError(
      'EVALUATION_ADMISSION',
      'Progressive Wiki evaluation requires source and admission services',
    )
  const snapshotId = digest(
    JSON.stringify([
      1,
      task.target.repoId,
      input.commit,
      pages.map((page) => JSON.stringify(page)),
    ]),
  )
  const admissions: SnapshotAdmissions = new Map()
  const results: KnowledgeResult[] = []
  const failures = z
    .record(z.string(), z.number().int().positive())
    .default({})
    .parse(task.evidence.snapshotFailures)
  const previousRetry = z
    .object({ candidateId: z.string(), attempts: z.number().int().positive() })
    .safeParse(task.evidence.evaluationRetry).data
  if (previousRetry)
    failures[previousRetry.candidateId] = previousRetry.attempts
  const evidenceIndex = new WikiIndex(
    index.store,
    { read: (id) => wiki.read(id, true) },
    index.provider,
    index.limits,
  )
  for (const page of pages) {
    signal.throwIfAborted()
    const candidateId = stableDigest([task.id, snapshotId, page.pageId])
    const terminal = evaluations.records.get(
      'evaluation-terminal:' + task.target.repoId,
      candidateId,
      z.object({ reportId: z.string() }),
    )
    if (terminal) {
      const result: KnowledgeResult = {
        pageId: page.pageId,
        candidateId,
        reportId: terminal.reportId,
        outcome: 'rejected',
      }
      evaluations.deleteChunked(
        'evaluation-frozen-inputs:' + task.target.repoId,
        candidateId,
      )
      evaluations.records.put(
        'evaluation-results:' + task.target.repoId + ':' + task.id,
        candidateId,
        result,
      )
      results.push(result)
      task.evidence.knowledgeSummary = knowledgeSummary(results)
      return { snapshotId, admissions, rejected: true, results }
    }
    const fixedSources = page.sources.length
      ? [...new Set(page.sources.map((ref) => ref.path))].map((path) => {
          const file = input.files.find((file) => file.ref.path === path)
          if (!file)
            throw new LylflowError(
              'EVALUATION_SOURCE',
              'Pinned page source is missing',
            )
          return { locator: input.commit + ':' + path, body: file.text }
        })
      : [
          {
            locator: input.commit + ':' + input.manifestSource.path,
            body: input.manifestSource.text,
          },
        ]
    let candidate = evaluations.candidate(task.target.repoId, candidateId)
    if (!candidate) {
      const current = await wiki.read(page.pageId, true)
      const managed = evaluations.records.get(
        'managed-pages',
        page.pageId,
        z.string(),
      )
      candidate = Candidate.parse({
        candidateId,
        repoId: task.target.repoId,
        taskId: task.id,
        pageId: page.pageId,
        title: page.title,
        body: `Snapshot ${snapshotId}; source ${input.commit}.\n\n${page.body}`,
        sourceRefs: fixedSources.map((source) => ({
          id: 'source:' + digest(source.locator),
          kind: 'commit',
          locator: source.locator,
          digest: digest(source.body),
        })),
        expectedDigest: managed ?? null,
        expectedGeneration:
          managed && current
            ? (evaluations.records.get(
                'wiki-generations',
                page.pageId,
                z.number(),
              ) ?? 0)
            : null,
      })
      evaluations.saveCandidate(candidate)
    }
    try {
      const evidence = await buildEvaluationInput(
        candidate,
        {
          task: {
            ...task,
            evidence: { ...task.evidence, importCommit: input.commit },
          },
          wiki,
          index: evidenceIndex,
          store: evaluations,
          config,
          async readSource(ref) {
            const source = fixedSources.find(
              (source) => source.locator === ref.locator,
            )
            if (!source)
              throw new LylflowError(
                'EVALUATION_SOURCE',
                'Source is not in the fixed generation',
              )
            return source.body
          },
        },
        signal,
      )
      evaluations.writeChunked(
        'evaluation-frozen-inputs:' + task.target.repoId,
        candidateId,
        evidence,
      )
      const report = await new EvaluationService(
        evaluations,
        config.evaluation,
        judge,
        (input) =>
          createTaskEvidenceTools(input, {
            task,
            wiki,
            index: evidenceIndex,
            store: evaluations,
            config,
            commandPort: deps.commandPort,
          }),
        (state) => {
          task.evidence.evaluationInvestigation = {
            candidateId,
            runId: state.runId,
            status: state.status,
            stopReason: state.stopReason,
            usage: state.usage,
          }
        },
      ).evaluate(evidence, signal)
      if (report.decision.kind === 'rejected') {
        const result: KnowledgeResult = {
          pageId: page.pageId,
          candidateId,
          reportId: report.reportId,
          outcome: 'rejected',
        }
        evaluations.transaction(() => {
          evaluations.records.put(
            'evaluation-results:' + task.target.repoId + ':' + task.id,
            candidateId,
            result,
          )
          evaluations.deleteChunked(
            'evaluation-frozen-inputs:' + task.target.repoId,
            candidateId,
          )
        })
        results.push(result)
        task.evidence.knowledgeSummary = knowledgeSummary(results)
        return { snapshotId, admissions, rejected: true, results }
      }
      admissions.set(page.pageId, {
        candidate,
        token: await wiki.admission.authorize(
          candidate,
          report.reportId,
          signal,
        ),
      })
      delete failures[candidateId]
      if (previousRetry?.candidateId === candidateId)
        delete task.evidence.evaluationRetry
    } catch (error) {
      signal.throwIfAborted()
      if (
        error instanceof LylflowError &&
        [
          'LYLFLOW_EVALUATION_INCONCLUSIVE',
          'LYLFLOW_EVALUATION_INPUT_LIMIT',
        ].includes(error.code)
      )
        throw error
      const attempts = (failures[candidateId] ?? 0) + 1
      failures[candidateId] = attempts
      task.evidence.snapshotFailures = failures
      task.evidence.evaluationRetry = {
        candidateId,
        attempts,
        nextAt: Date.now() + config.limits.pollMs,
        errorCode:
          error instanceof LylflowError
            ? error.code
            : 'LYLFLOW_EVALUATION_INFRA',
      }
      throw new LylflowError(
        'EVALUATION_RETRY',
        error instanceof Error ? error.message : 'Snapshot evaluation failed',
        { cause: error },
      )
    }
  }
  delete task.evidence.snapshotFailures
  delete task.evidence.evaluationRetry
  return { snapshotId, admissions, rejected: false, results }
}
