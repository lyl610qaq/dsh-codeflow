/** Durable conflict selections resume the original task through independent evaluation. */
import { z } from 'zod'
import type { Wiki } from '../wiki/provider.ts'
import { decodeWikiDocument } from '../wiki/provider.ts'
import { Task } from '../store.ts'
import type { EvaluationStore } from './store.ts'
import { Candidate } from './types.ts'
import { AdmissionToken } from './admission.ts'
import { LylflowError } from '../error.ts'
import { digest } from '../ids.ts'
import { stableDigest } from './rules.ts'
import { EvaluationService } from './service.ts'
import { createTaskEvidenceTools } from './evidence-tools.ts'
import { buildEvaluationInput } from './input.ts'
import { PageEligibility, releasePageHold } from './eligibility.ts'
import { KnowledgeResult } from '../wiki/compile.ts'
import type { compileWikiPage } from '../wiki/compile.ts'

const Decision = z.object({
  kind: z.enum(['accept', 'merge', 'reject']),
  text: z.string().optional(),
  reason: z.string().optional(),
})
const Conflict = z.object({
  candidateId: z.string(),
  id: z.string(),
  title: z.string(),
  state: z.string(),
  taskId: z.string().optional(),
  evaluated: AdmissionToken.optional(),
})
const Reference = z.object({ candidateId: z.string(), taskId: z.string() })
const Resolution = z.object({
  repoId: z.string(),
  candidateId: z.string(),
  operationId: z.string(),
  taskId: z.string(),
  originalCandidateId: z.string(),
  pageId: z.string(),
  expectedDigest: z.string().nullable(),
  expectedGeneration: z.number().nullable(),
  decision: Decision.omit({ text: true }),
  selectedText: z.string().optional(),
  selectedDigest: z.string(),
  requestDigest: z.string(),
  state: z.enum(['queued', 'finalizing', 'completed', 'stale']),
  result: KnowledgeResult.optional(),
  reportId: z.string().optional(),
  evaluatedCandidateId: z.string().optional(),
})

/** Persist one administrator choice and wake its original writing-Wiki step.
 * @param request - Project conflict, expected current revision and idempotent operation.
 * @param deps - Shared provider and evaluation persistence.
 * @returns Original task identity and persistent submission state.
 */
export async function queueEvaluatedResolution(
  request: {
    repoId: string
    candidateId: string
    operationId: string
    expectedDigest: string | null
    decision: {
      kind: 'accept' | 'merge' | 'reject'
      text?: string
      reason?: string
    }
  },
  deps: { wiki: Wiki; evaluations: EvaluationStore },
): Promise<{ taskId: string; state: 'queued' | 'completed' }> {
  const { wiki, evaluations } = deps
  const collection = 'evaluation-resolutions:' + request.repoId
  const requestDigest = stableDigest(request)
  const saved = evaluations.readChunked(
    collection,
    request.operationId,
    Resolution,
  )
  if (saved) {
    if (saved.requestDigest !== requestDigest)
      throw new LylflowError(
        'STALE',
        'Operation ID was reused with a different conflict selection',
      )
    if (saved.state === 'stale')
      throw new LylflowError(
        'STALE',
        'This selection is stale; read the current page and submit a new operation',
      )
    return {
      taskId: saved.taskId,
      state: saved.state === 'completed' ? 'completed' : 'queued',
    }
  }
  const conflict = evaluations.records.get(
    'conflicts:' + request.repoId,
    request.candidateId,
    Conflict,
  )
  if (
    !conflict ||
    !conflict.id.startsWith('projects/repo-' + request.repoId + '/')
  )
    throw new LylflowError('PROJECT', 'Unknown project conflict')
  if (!['pending', 'evaluating'].includes(conflict.state))
    throw new LylflowError('STALE', 'Conflict already has a terminal decision')
  const reference = evaluations.records.get(
    'evaluation-conflict-candidates:' + request.repoId,
    request.candidateId,
    Reference,
  )
  const originalCandidateId =
    reference?.candidateId ?? conflict.evaluated?.candidateId
  const taskId = reference?.taskId ?? conflict.taskId
  if (!originalCandidateId || !taskId)
    throw new LylflowError(
      'EVALUATION_REQUIRED',
      'This conflict has no automatic candidate to reevaluate',
    )
  const task = evaluations.records.task(taskId)
  if (
    !task ||
    task.target.repoId !== request.repoId ||
    ['completed', 'cancelled'].includes(task.state)
  )
    throw new LylflowError('STALE', 'Conflict task is no longer resumable')
  if (request.decision.kind === 'reject' && !request.decision.reason?.trim())
    throw new LylflowError(
      'INPUT',
      'Record a reason for rejecting the selected knowledge',
    )
  const file = await wiki.candidate(request.repoId, request.candidateId)
  const selectedText =
    request.decision.kind === 'merge' ? request.decision.text : file.text
  if (selectedText === undefined)
    throw new LylflowError('INPUT', 'Merged Markdown is required')
  if (Buffer.byteLength(selectedText) > wiki.limits.maxBytes)
    throw new LylflowError(
      'LIMIT',
      'Selected Markdown exceeds the page byte budget',
    )
  const current = await wiki.read(conflict.id, true)
  if ((current?.digest ?? null) !== request.expectedDigest)
    throw new LylflowError(
      'STALE',
      'Page changed before the conflict selection',
    )
  if (
    !wiki.limits.exclusive &&
    request.decision.kind !== 'reject' &&
    current?.digest !== digest(selectedText)
  )
    throw new LylflowError(
      'STALE',
      'Save the selected Markdown externally before confirming its revision',
    )
  const generation = current
    ? (evaluations.records.get('wiki-generations', conflict.id, z.number()) ??
      0)
    : null
  evaluations.transaction(() => {
    const replay = evaluations.readChunked(
      collection,
      request.operationId,
      Resolution,
    )
    if (replay) {
      if (replay.requestDigest !== requestDigest)
        throw new LylflowError(
          'STALE',
          'Operation ID was reused with a different selection',
        )
      return
    }
    const chosen = evaluations.records.get(
      'evaluation-resolution-selection:' + request.repoId,
      request.candidateId,
      z.string(),
    )
    if (chosen)
      throw new LylflowError(
        'STALE',
        'Another administrator already selected this conflict',
      )
    const latestTask = evaluations.records.task(taskId)
    if (!latestTask || latestTask.revision !== task.revision)
      throw new LylflowError(
        'STALE',
        'Task changed before the conflict selection',
      )
    evaluations.writeChunked(
      collection,
      request.operationId,
      Resolution.parse({
        repoId: request.repoId,
        candidateId: request.candidateId,
        operationId: request.operationId,
        taskId,
        originalCandidateId,
        pageId: conflict.id,
        expectedDigest: request.expectedDigest,
        expectedGeneration: generation,
        decision: {
          kind: request.decision.kind,
          reason: request.decision.reason,
        },
        selectedText,
        selectedDigest: digest(selectedText),
        requestDigest,
        state: 'queued',
      }),
    )
    evaluations.records.put(
      'evaluation-resolution-selection:' + request.repoId,
      request.candidateId,
      request.operationId,
    )
    const fullConflict = evaluations.records.get(
      'conflicts:' + request.repoId,
      request.candidateId,
      z.record(z.string(), z.unknown()),
    )!
    evaluations.records.put(
      'conflicts:' + request.repoId,
      request.candidateId,
      { ...fullConflict, state: 'evaluating' },
    )
    evaluations.records.put(
      'tasks',
      taskId,
      Task.parse({
        ...latestTask,
        state: 'writing_wiki',
        resumeAt: 'writing_wiki',
        attempts: 0,
        nextAt: 0,
        revision: latestTask.revision + 1,
        error: undefined,
        evidence: {
          ...latestTask.evidence,
          evaluatedResolution: request.operationId,
        },
      }),
    )
  })
  return { taskId, state: 'queued' }
}

/** Resume persisted choices using the same evidence builder, Judge and admission service.
 * @param deps - Normal automatic Wiki compilation dependencies.
 * @returns A writing-Wiki substep; no model work runs in an HTTP request or provider lock.
 */
export function createConflictEvaluator(
  deps: Parameters<typeof compileWikiPage>[1],
) {
  return {
    async resumeEvaluatedResolution(
      task: Task,
      signal: AbortSignal,
    ): Promise<KnowledgeResult> {
      const operationId = z.string().parse(task.evidence.evaluatedResolution)
      const { evaluations, wiki, config, index, judge } = deps
      const collection = 'evaluation-resolutions:' + task.target.repoId
      const savedResolution = evaluations.readChunked(
        collection,
        operationId,
        Resolution,
      )
      if (
        !savedResolution ||
        savedResolution.taskId !== task.id ||
        savedResolution.repoId !== task.target.repoId
      )
        throw new LylflowError(
          'EVALUATION_STORAGE',
          'Persisted conflict selection is missing or belongs to another task',
        )
      const resolution = savedResolution
      if (resolution.state === 'completed' && resolution.result)
        return resolution.result
      if (resolution.state === 'stale')
        throw new LylflowError(
          'WIKI_SELECTION_STALE',
          'Selection is stale; read and select the current revision',
        )
      function invalidateSelection(): never {
        evaluations.transaction(() => {
          evaluations.writeChunked(collection, operationId, {
            ...resolution,
            selectedText: undefined,
            state: 'stale',
          })
          const chosen = evaluations.records.get(
            'evaluation-resolution-selection:' + resolution.repoId,
            resolution.candidateId,
            z.string(),
          )
          if (chosen === operationId)
            evaluations.records.delete(
              'evaluation-resolution-selection:' + resolution.repoId,
              resolution.candidateId,
            )
          const conflict = evaluations.records.get(
            'conflicts:' + resolution.repoId,
            resolution.candidateId,
            z.record(z.string(), z.unknown()),
          )
          if (conflict)
            evaluations.records.put(
              'conflicts:' + resolution.repoId,
              resolution.candidateId,
              { ...conflict, state: 'pending' },
            )
          delete task.evidence.evaluatedResolution
          delete task.evidence.evaluationRetry
          const latest = evaluations.records.task(task.id)
          if (latest?.revision === task.revision)
            evaluations.records.put(
              'tasks',
              task.id,
              Task.parse({
                ...latest,
                revision: latest.revision + 1,
                state: 'blocked',
                resumeAt: 'writing_wiki',
                evidence: task.evidence,
                error:
                  'Selection is stale; read and select the current page revision',
              }),
            )
        })
        throw new LylflowError(
          'WIKI_SELECTION_STALE',
          'Selection is stale; read and select the current page revision',
        )
      }
      let recoveredCommit: KnowledgeResult | undefined
      if (resolution.reportId && resolution.evaluatedCandidateId) {
        const binding = evaluations.records.get(
          'evaluation-bindings:' + resolution.repoId,
          resolution.reportId,
          z.object({
            pageId: z.string(),
            digest: z.string(),
            generation: z.number(),
          }),
        )
        const report = evaluations.report(
          resolution.repoId,
          resolution.reportId,
        )
        if (
          binding &&
          report &&
          report.decision.kind !== 'rejected' &&
          binding.pageId === resolution.pageId &&
          report.candidateId === resolution.evaluatedCandidateId
        )
          recoveredCommit = {
            pageId: resolution.pageId,
            candidateId: resolution.evaluatedCandidateId,
            reportId: report.reportId,
            outcome:
              binding.generation === resolution.expectedGeneration
                ? 'no_change'
                : report.decision.kind,
            written: binding,
          }
      }
      if (
        !resolution.result &&
        !recoveredCommit &&
        resolution.decision.kind !== 'reject'
      ) {
        const observed = await wiki.read(resolution.pageId, true)
        const generation = observed
          ? (evaluations.records.get(
              'wiki-generations',
              resolution.pageId,
              z.number(),
            ) ?? 0)
          : null
        if (
          (observed?.digest ?? null) !== resolution.expectedDigest ||
          generation !== resolution.expectedGeneration
        )
          invalidateSelection()
      }
      let result = resolution.result ?? recoveredCommit
      if (!result) {
        const original = evaluations.candidate(
          resolution.repoId,
          resolution.originalCandidateId,
        )
        if (
          !original ||
          original.taskId !== task.id ||
          resolution.selectedText === undefined
        )
          throw new LylflowError(
            'EVALUATION_STORAGE',
            'Selected candidate evidence is missing',
          )
        if (resolution.decision.kind === 'reject') {
          const conflict = evaluations.records.get(
            'conflicts:' + resolution.repoId,
            resolution.candidateId,
            Conflict,
          )
          if (!conflict?.evaluated)
            throw new LylflowError(
              'EVALUATION_STORAGE',
              'Operator rejection has no original evaluation report',
            )
          result = {
            pageId: resolution.pageId,
            candidateId: resolution.originalCandidateId,
            reportId: conflict.evaluated.reportId,
            outcome: 'rejected',
          }
        } else {
          const parsed = decodeWikiDocument(resolution.selectedText)
          const title = parsed.title || original.title
          const candidate = Candidate.parse({
            ...original,
            candidateId: stableDigest([
              original.candidateId,
              operationId,
              resolution.selectedDigest,
              resolution.expectedDigest,
              resolution.expectedGeneration,
            ]),
            title,
            body: parsed.body,
            expectedDigest: resolution.expectedDigest,
            expectedGeneration: resolution.expectedGeneration,
          })
          const terminal = evaluations.records.get(
            'evaluation-terminal:' + resolution.repoId,
            candidate.candidateId,
            z.object({ reportId: z.string(), taskId: z.string() }),
          )
          let report = terminal
            ? evaluations.report(resolution.repoId, terminal.reportId)
            : undefined
          if (
            terminal &&
            (!report ||
              report.decision.kind !== 'rejected' ||
              report.candidateId !== candidate.candidateId ||
              report.taskId !== task.id)
          )
            throw new LylflowError(
              'EVALUATION_STORAGE',
              'Rejected selected candidate has no matching terminal report',
            )
          if (!report) {
            try {
              evaluations.saveCandidate(candidate)
              const conflict = evaluations.records.get(
                'conflicts:' + resolution.repoId,
                resolution.candidateId,
                Conflict,
              )
              const priorInput = conflict?.evaluated
                ? evaluations.input(
                    resolution.repoId,
                    conflict.evaluated.reportId,
                  )
                : undefined
              const input = await buildEvaluationInput(
                candidate,
                {
                  task: priorInput?.baselineSha
                    ? {
                        ...task,
                        evidence: {
                          ...task.evidence,
                          importCommit: priorInput.baselineSha,
                        },
                      }
                    : task,
                  wiki,
                  index,
                  store: evaluations,
                  config,
                  async readSource(ref, readSignal) {
                    const source = priorInput?.sources.find(
                      (source) =>
                        stableDigest(source.ref) === stableDigest(ref),
                    )
                    if (source) {
                      if (digest(source.body) !== ref.digest)
                        throw new LylflowError(
                          'EVALUATION_SOURCE',
                          'Original conflict source digest changed',
                        )
                      return source.body
                    }
                    return deps.readSource(ref, readSignal)
                  },
                },
                signal,
              )
              evaluations.writeChunked(
                'evaluation-resolution-inputs:' + resolution.repoId,
                candidate.candidateId,
                input,
              )
              report = await new EvaluationService(
                evaluations,
                config.evaluation,
                judge,
                (input) =>
                  createTaskEvidenceTools(input, {
                    task,
                    wiki,
                    index,
                    store: evaluations,
                    config,
                    commandPort: deps.commandPort,
                  }),
                (state) => {
                  task.evidence.evaluationInvestigation = {
                    candidateId: candidate.candidateId,
                    runId: state.runId,
                    status: state.status,
                    stopReason: state.stopReason,
                    usage: state.usage,
                  }
                },
              ).evaluate(input, signal)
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
              const prior = z
                .object({ candidateId: z.string(), attempts: z.number() })
                .safeParse(task.evidence.evaluationRetry).data
              const attempts =
                (prior?.candidateId === candidate.candidateId
                  ? prior.attempts
                  : 0) + 1
              task.evidence.evaluationRetry = {
                candidateId: candidate.candidateId,
                attempts,
                nextAt: Date.now() + config.limits.pollMs,
                errorCode:
                  error instanceof LylflowError
                    ? error.code
                    : 'LYLFLOW_EVALUATION_INFRA',
              }
              throw new LylflowError(
                'EVALUATION_RETRY',
                error instanceof Error
                  ? error.message
                  : 'Conflict evaluation failed',
                { cause: error },
              )
            }
          }
          if (report.decision.kind === 'rejected') {
            evaluations.rejectCandidate(report)
            result = {
              pageId: candidate.pageId,
              candidateId: candidate.candidateId,
              reportId: report.reportId,
              outcome: 'rejected',
            }
          } else {
            if (!wiki.admission)
              throw new LylflowError(
                'EVALUATION_ADMISSION',
                'Conflict evaluation admission is unavailable',
              )
            const token = await wiki.admission.authorize(
              candidate,
              report.reportId,
              signal,
            )
            evaluations.writeChunked(collection, operationId, {
              ...resolution,
              reportId: report.reportId,
              evaluatedCandidateId: candidate.candidateId,
            })
            let written
            try {
              written = wiki.limits.exclusive
                ? await wiki.writeEvaluated(candidate, token, signal)
                : await wiki.confirmEvaluatedExternal(
                    candidate,
                    token,
                    resolution.selectedText,
                    signal,
                  )
            } catch (error) {
              if (
                error instanceof LylflowError &&
                (error.code === 'LYLFLOW_STALE' ||
                  error.code === 'LYLFLOW_WIKI_CONFLICT')
              )
                invalidateSelection()
              throw error
            }
            if (written.kind === 'conflict')
              throw new LylflowError(
                'WIKI_CONFLICT',
                'Page changed during selected content evaluation; review the current revision',
              )
            result = {
              pageId: candidate.pageId,
              candidateId: candidate.candidateId,
              reportId: report.reportId,
              outcome:
                written.generation === candidate.expectedGeneration
                  ? 'no_change'
                  : report.decision.kind,
              written: {
                digest: written.digest,
                generation: written.generation,
              },
            }
          }
        }
        evaluations.writeChunked(collection, operationId, {
          ...resolution,
          selectedText: undefined,
          state: 'finalizing',
          result,
        })
      }
      if (!result)
        throw new LylflowError(
          'EVALUATION_STORAGE',
          'Conflict evaluation has no terminal result',
        )
      if (result.written)
        evaluations.records.put(
          'managed-pages',
          result.pageId,
          result.written.digest,
        )
      const hold = evaluations.records.get(
        'evaluation-eligibility:' + resolution.repoId,
        resolution.pageId,
        PageEligibility,
      )
      if (hold?.operationId === resolution.candidateId) {
        let deniedDigest = resolution.selectedDigest
        if (deniedDigest === hold.allowedDigest && hold.blockedDigest !== null)
          deniedDigest = hold.blockedDigest
        let deniedGeneration = resolution.expectedGeneration ?? 0
        if (result.outcome === 'rejected') {
          const observed = await wiki.read(resolution.pageId, true)
          const observedGeneration = observed
            ? (evaluations.records.get(
                'wiki-generations',
                resolution.pageId,
                z.number(),
              ) ?? 0)
            : null
          if (
            observed &&
            (observed.digest !== hold.allowedDigest ||
              observedGeneration !== hold.allowedGeneration)
          ) {
            deniedDigest = observed.digest
            deniedGeneration = observedGeneration ?? 0
          }
        }
        evaluations.transaction(() => {
          if (
            result.outcome === 'rejected' &&
            resolution.selectedDigest !== deniedDigest &&
            resolution.selectedDigest !== hold.allowedDigest
          )
            evaluations.records.put(
              'evaluation-denied:' +
                resolution.repoId +
                ':' +
                digest(resolution.pageId),
              resolution.selectedDigest,
              {
                operationId: resolution.candidateId,
                generation: resolution.expectedGeneration ?? 0,
              },
            )
          releasePageHold(evaluations.records, {
            repoId: resolution.repoId,
            pageId: resolution.pageId,
            operationId: resolution.candidateId,
            digest: result.written?.digest ?? deniedDigest,
            generation: result.written?.generation ?? deniedGeneration,
            accepted: result.outcome !== 'rejected',
          })
        })
        if (result.written && !resolution.pageId.includes('/rules/'))
          evaluations.records.put('wiki-index', resolution.pageId, {
            repo: resolution.repoId,
            id: resolution.pageId,
            ...result.written,
          })
      }
      let conflictState: 'accepted' | 'quality_rejected' | 'operator_rejected' =
        'accepted'
      if (result.outcome === 'rejected')
        conflictState =
          resolution.decision.kind === 'reject'
            ? 'operator_rejected'
            : 'quality_rejected'
      await wiki.finalizeEvaluatedConflict(
        resolution.repoId,
        resolution.candidateId,
        {
          state: conflictState,
          reportId: result.reportId,
          operationId,
          digest: result.written?.digest,
          generation: result.written?.generation,
          reason: resolution.decision.reason,
        },
      )
      evaluations.transaction(() => {
        evaluations.records.put(
          'evaluation-results:' + resolution.repoId + ':' + task.id,
          resolution.originalCandidateId,
          result,
        )
        evaluations.writeChunked(collection, operationId, {
          ...resolution,
          selectedText: undefined,
          state: 'completed',
          result,
        })
        if (result.outcome === 'rejected') {
          const originalConflict = evaluations.records.get(
            'conflicts:' + resolution.repoId,
            resolution.candidateId,
            Conflict,
          )
          if (originalConflict?.evaluated)
            evaluations.deleteChunked(
              'evaluation-inputs:' + resolution.repoId,
              originalConflict.evaluated.reportId,
            )
          evaluations.deleteChunked(
            'evaluation-candidates:' + resolution.repoId,
            resolution.originalCandidateId,
          )
          evaluations.deleteChunked(
            'evaluation-frozen-inputs:' + resolution.repoId,
            resolution.originalCandidateId,
          )
        }
        evaluations.deleteChunked(
          'evaluation-resolution-inputs:' + resolution.repoId,
          result.candidateId,
        )
      })
      delete task.evidence.evaluationRetry
      return result
    },
  }
}
