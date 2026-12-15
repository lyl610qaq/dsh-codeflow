/** Freeze complete candidate evidence before invoking the isolated semantic assessor. */
import { z } from 'zod'
import type { Task } from '../store.ts'
import type { Wiki } from '../wiki/provider.ts'
import type { WikiIndex } from '../wiki/vector-index.ts'
import type { Config } from '../config.ts'
import { projectRules } from '../wiki/project.ts'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import { AttemptId, EvaluationInput, ClaimCheck } from './types.ts'
import type { Candidate, SourceRef } from './types.ts'
import type { EvaluationStore } from './store.ts'
import { stableDigest } from './rules.ts'
import { readToolTraces } from './trace.ts'
import { listRetrievals, loadRetrievalReferences } from './retrieval.ts'
import { createEvidenceHandles } from './evidence-tools.ts'

/** Freeze complete content evidence and bounded process excerpts for one assessment.
 * @param candidate Semantic candidate and intended page revision.
 * @param context Host-owned readers; source failures reject without truncating core content.
 * @param signal Cancels evidence reading before model work begins.
 * @returns Validated input with explicit coverage for omitted process excerpts.
 */
export async function buildEvaluationInput(
  candidate: Candidate,
  context: {
    task: Task
    wiki: Wiki
    index: WikiIndex
    store: EvaluationStore
    config: Config
    readSource(ref: SourceRef, signal: AbortSignal): Promise<string>
  },
  signal: AbortSignal,
): Promise<EvaluationInput> {
  const { task, wiki, index, store, config } = context
  signal.throwIfAborted()
  const inputBytes = config.evaluation.inputBytes
  if (Buffer.byteLength(candidate.body) > inputBytes)
    throw new LylflowError(
      'EVALUATION_INPUT_LIMIT',
      'Candidate exceeds complete evidence input budget',
    )
  const sources = []
  let bytes = Buffer.byteLength(JSON.stringify(candidate))
  for (const ref of candidate.sourceRefs) {
    signal.throwIfAborted()
    if (
      ref.kind === 'wiki' &&
      !ref.locator.startsWith('projects/repo-' + candidate.repoId + '/')
    )
      throw new LylflowError(
        'EVALUATION_SOURCE',
        'Evaluation source belongs to another project',
      )
    const body = await context.readSource(ref, signal)
    bytes += Buffer.byteLength(body)
    if (bytes > inputBytes)
      throw new LylflowError(
        'EVALUATION_INPUT_LIMIT',
        'Complete source evidence exceeds input budget',
      )
    sources.push({ ref, body })
  }
  const rules = await projectRules(
    config.wikiRoot,
    candidate.repoId,
    inputBytes,
  )
  const current = await wiki.read(candidate.pageId, true)
  const previous = current
    ? {
        pageId: current.id,
        title: current.title,
        body: current.body,
        digest: current.digest,
        generation:
          store.records.get('wiki-generations', current.id, z.number()) ?? 0,
      }
    : null
  const comparisons = await index.searchWithSnapshot(
    candidate.repoId,
    candidate.title,
    signal,
    {
      purpose: 'related',
      baselineSha:
        typeof task.evidence.baseSha === 'string'
          ? task.evidence.baseSha
          : null,
    },
  )
  const related = comparisons.pages
    .filter((page) => page.id !== candidate.pageId)
    .slice(0, config.evaluation.relatedPages)
    .map((page) => ({
      pageId: page.id,
      title: page.title,
      body: page.body,
      digest: page.digest,
      generation:
        store.records.get('wiki-generations', page.id, z.number()) ?? 0,
    }))
  const traces = readToolTraces(store, candidate.repoId, candidate.taskId)
  const retrievals = listRetrievals(
    store,
    candidate.repoId,
    candidate.taskId,
  ).filter(
    (record) =>
      record.snapshot.purpose === 'requirement' ||
      record.snapshot.purpose === 'disclosure',
  )
  const referenceFile = config.repositories.find(
    (repo) => repo.repoId === candidate.repoId,
  )?.retrievalReferenceFile
  const references = referenceFile
    ? await loadRetrievalReferences(
        referenceFile,
        candidate.repoId,
        config.evaluation,
        signal,
      )
    : []
  const evidenceRecords = [
    ...traces.calls.map((call) => ({
      id: call.id,
      kind: 'tool' as const,
      body: JSON.stringify(call),
    })),
    ...retrievals.map((record) => ({
      id: record.id,
      kind: 'retrieval' as const,
      body: JSON.stringify({
        snapshot: record.snapshot,
        reference: references.find(
          (ref) =>
            ref.queryDigest === record.snapshot.queryDigest &&
            !!ref.corpusSnapshotDigest &&
            ref.corpusSnapshotDigest === record.snapshot.corpusSnapshotDigest &&
            ref.baselineSha === record.snapshot.baselineSha,
        ),
      }),
    })),
  ]
  const attemptKey =
    candidate.repoId + ':' + candidate.taskId + ':' + candidate.candidateId
  let attemptId = store.records.get(
    'evaluation-attempts',
    attemptKey,
    AttemptId,
  )
  if (!attemptId) {
    attemptId = AttemptId.parse(stableDigest([attemptKey, 'evaluation']))
    store.records.put('evaluation-attempts', attemptKey, attemptId)
  }
  let baselineSha: string | null = null
  if (typeof task.evidence.baseSha === 'string')
    baselineSha = task.evidence.baseSha
  if (typeof task.evidence.importCommit === 'string')
    baselineSha = task.evidence.importCommit
  let retrievalCoverage: EvaluationInput['coverage']['retrieval'] = {
    status: 'not_applicable',
    reason: 'This task performed no retrieval',
  }
  if (retrievals.length) {
    retrievalCoverage = {
      status: 'complete',
      reason:
        'Actual injected retrieval fragments captured from task execution',
    }
    if (
      retrievals.some(
        (record) => record.snapshot.coverage.status !== 'complete',
      )
    )
      retrievalCoverage.status = 'partial'
  }
  retrievalCoverage =
    store.records.get(
      'evaluation-retrieval-gaps',
      task.id,
      z.object({ status: z.literal('partial'), reason: z.string() }),
    ) ?? retrievalCoverage
  const input = EvaluationInput.parse({
    candidate,
    attemptId,
    baselineSha,
    sources,
    rules: { body: rules, digest: digest(rules) },
    previous,
    related,
    toolTraceIds: traces.calls.map((call) => call.id),
    retrievalIds: retrievals.map((record) => record.id),
    evidenceRecords: [],
    evidenceDigest: stableDigest({
      traces: traces.digest,
      retrievals: evidenceRecords.filter(
        (record) => record.kind === 'retrieval',
      ),
    }),
    coverage: {
      toolTrace: traces.coverage,
      retrieval: retrievalCoverage,
    },
    rubricVersion: 1,
  })
  input.requiredChecks = [
    ...sources.map((source) => ({
      claimId: 'source:' + source.ref.id,
      text: 'Verify candidate assertions against source ' + source.ref.locator,
      dimensions: [
        'resultQuality',
        'sourceCredibility',
        'completeness',
      ] as const,
      required: true,
      status: 'unresolved' as const,
      supportingIds: [],
      refutingIds: [],
      reason: 'Core source requires active verification',
    })),
    {
      claimId: 'rules',
      text: 'Verify the candidate follows applicable project rules',
      dimensions: ['resultQuality', 'completeness'],
      required: true,
      status: 'unresolved',
      supportingIds: [],
      refutingIds: [],
      reason: 'Project rules require explicit coverage',
    },
    {
      claimId: 'comparison',
      text: 'Compare the candidate with the actual previous version and bounded same-project knowledge',
      dimensions: ['consistency'],
      required: true,
      status: 'unresolved',
      supportingIds: [],
      refutingIds: [],
      reason: 'Comparison scope must be checked before declaring consistency',
    },
  ].map((claim) => ClaimCheck.parse(claim))
  input.evidenceHandles = createEvidenceHandles(input, config)
  let encodedBytes = Buffer.byteLength(JSON.stringify(input))
  if (encodedBytes > inputBytes)
    throw new LylflowError(
      'EVALUATION_INPUT_LIMIT',
      'Complete evaluation evidence exceeds input budget; no core evidence was truncated',
    )
  function markOmitted(kind: 'tool' | 'retrieval') {
    const key = kind === 'tool' ? 'toolTrace' : 'retrieval'
    input.coverage[key] = {
      status: 'partial',
      reason:
        'Process evidence omitted from the Judge input byte budget; durable captures remain available',
    }
  }
  for (const record of evidenceRecords) {
    const recordBytes =
      Buffer.byteLength(JSON.stringify(record)) +
      (input.evidenceRecords.length ? 1 : 0)
    if (encodedBytes + recordBytes > inputBytes) {
      markOmitted(record.kind)
      continue
    }
    input.evidenceRecords.push(record)
    encodedBytes += recordBytes
  }
  while (
    Buffer.byteLength(JSON.stringify(input)) > inputBytes &&
    input.evidenceRecords.length
  ) {
    const omitted = input.evidenceRecords.pop()!
    markOmitted(omitted.kind)
  }
  if (Buffer.byteLength(JSON.stringify(input)) > inputBytes)
    throw new LylflowError(
      'EVALUATION_INPUT_LIMIT',
      'Core evaluation evidence exceeds input budget',
    )
  return input
}
