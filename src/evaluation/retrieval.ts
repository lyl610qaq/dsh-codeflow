/** Actual injected Wiki fragments and optional version-matched retrieval references. */
import { createHash, randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { z } from 'zod'
import { LylflowError } from '../error.ts'
import type { EvaluationStore } from './store.ts'
import type { EvaluationPolicy } from './policy.ts'
import { SourceRef } from '../wiki/source-manifest.ts'

const Coverage = z.object({
  status: z.enum(['complete', 'partial', 'unavailable', 'not_applicable']),
  reason: z.string(),
})
const Ranked = z.object({
  pageId: z.string(),
  digest: z.string(),
  generation: z.number().int().nonnegative(),
  score: z.number().finite(),
})
const Injected = z.object({
  pageId: z.string(),
  digest: z.string(),
  generation: z.number().int().nonnegative().nullable(),
  score: z.number().finite().nullable(),
  title: z.string(),
  body: z.string(),
  sources: z.array(z.union([z.string(), SourceRef])),
  truncated: z.boolean(),
  rendered: z.string().optional(),
  fragmentDigest: z.string().optional(),
  sourceSnapshotId: z.string().optional(),
  sourceCommit: z.string().optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
})
const SnapshotContent = z.object({
  repoId: z.string(),
  query: z.string(),
  model: z.string(),
  topK: z.number().int().nonnegative(),
  baselineSha: z.string().nullable(),
  purpose: z.enum(['requirement', 'related', 'disclosure', 'investigation']),
  ranked: z.array(Ranked),
  injected: z.array(Injected),
  coverage: Coverage,
  corpusSnapshotDigest: z.string().min(1).nullable().optional(),
})
/** Durable retrieval evidence; digest excludes the capture ID. */
export const RetrievalSnapshot = SnapshotContent.extend({
  id: z.string(),
  queryDigest: z.string(),
  snapshotDigest: z.string(),
  retrievalResultDigest: z.string().min(1).optional(),
}).superRefine((value, ctx) => {
  if (
    value.queryDigest !== hash(value.query) ||
    value.snapshotDigest !==
      hash(JSON.stringify(SnapshotContent.parse(value))) ||
    (value.retrievalResultDigest !== undefined &&
      value.retrievalResultDigest !== resultDigest(value))
  )
    ctx.addIssue({
      code: 'custom',
      message: 'Retrieval evidence digest does not match its captured content',
    })
  if (
    [...value.ranked, ...value.injected].some(
      (page) => !page.pageId.startsWith('projects/repo-' + value.repoId + '/'),
    )
  )
    ctx.addIssue({
      code: 'custom',
      message: 'Retrieval contains a foreign project page',
    })
})
export type RetrievalSnapshot = z.infer<typeof RetrievalSnapshot>
/** A complete, versioned answer set for one query over an exact corpus revision. */
export const RetrievalReference = z
  .object({
    repoId: z.string(),
    queryDigest: z.string(),
    corpusSnapshotDigest: z.string().min(1).optional(),
    snapshotDigest: z.string().optional(),
    referenceVersion: z.string().trim().min(1),
    baselineSha: z.string().nullable(),
    expectedPageIds: z.array(z.string()),
    complete: z.boolean(),
  })
  .refine(
    (value) =>
      value.corpusSnapshotDigest !== undefined ||
      value.snapshotDigest !== undefined,
    'Reference requires a corpus or legacy snapshot identity',
  )
export type RetrievalReference = z.infer<typeof RetrievalReference>
const Scope = z.object({
  repoId: z.string(),
  taskId: z.string(),
  attemptId: z.string(),
  phase: z.enum(['planning', 'implementing', 'wiki']),
})
/** Task and attempt identity retained independently of the retrieval query. */
export const RecordedRetrieval = z.object({
  id: z.string(),
  scope: Scope,
  snapshot: RetrievalSnapshot,
})
export type RecordedRetrieval = z.infer<typeof RecordedRetrieval>
const Budget = z.object({
  count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
})
const Index = z.object({
  id: z.string(),
  digest: z.string(),
  recordDigest: z.string(),
})
function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}
function resultDigest(value: z.infer<typeof SnapshotContent>) {
  return hash(
    JSON.stringify({
      query: value.query,
      model: value.model,
      topK: value.topK,
      ranked: value.ranked,
      injected: value.injected,
    }),
  )
}

/**
 * Freeze the exact fragments selected for injection; no lookup is performed.
 * @param input Actual query, ranked candidates and injected fragments.
 * @returns A new capture ID and a stable identity covering all retrieval facts.
 */
export function buildRetrievalSnapshot(
  input: z.input<typeof SnapshotContent>,
): RetrievalSnapshot {
  const content = SnapshotContent.parse(input)
  const prefix = 'projects/repo-' + content.repoId + '/'
  if (
    [...content.ranked, ...content.injected].some(
      (page) => !page.pageId.startsWith(prefix),
    )
  )
    throw new LylflowError(
      'EVALUATION_RETRIEVAL_INVALID',
      'Retrieval contains a foreign project page',
    )
  const queryDigest = hash(content.query)
  return {
    ...content,
    id: randomUUID(),
    queryDigest,
    snapshotDigest: hash(JSON.stringify(content)),
    retrievalResultDigest: resultDigest(content),
  }
}

/**
 * Capture a successful pinned Wiki read, including the exact returned line fragment.
 * @param repoId Owning project.
 * @param baselineSha Task code baseline, or null when absent.
 * @param request Actual read arguments, also used as the reference query identity.
 * @param result Actual reader output; source snapshot identity substitutes for a mutable generation.
 * @param pageDigest Full page digest from the pinned snapshot manifest.
 * @returns Disclosure evidence with no synthetic similarity score.
 */
export function buildDisclosureSnapshot(
  repoId: string,
  baselineSha: string | null,
  request: { pageId: string; startLine?: number; lineCount?: number },
  result: {
    pageId: string
    title: string
    text: string
    snapshotId: string
    sourceCommit: string
    startLine: number
    endLine: number
    truncated: boolean
    sources: (string | SourceRef)[]
  },
  pageDigest: string,
): RetrievalSnapshot {
  return buildRetrievalSnapshot({
    repoId,
    baselineSha,
    query: JSON.stringify(request),
    model: 'pinned-wiki-disclosure',
    topK: 0,
    purpose: 'disclosure',
    ranked: [],
    injected: [
      {
        pageId: result.pageId,
        title: result.title,
        body: result.text,
        digest: pageDigest,
        fragmentDigest: hash(result.text),
        rendered: JSON.stringify(result),
        generation: null,
        score: null,
        sources: result.sources,
        truncated: result.truncated,
        sourceSnapshotId: result.snapshotId,
        sourceCommit: result.sourceCommit,
        startLine: result.startLine,
        endLine: result.endLine,
      },
    ],
    coverage: {
      status: 'complete',
      reason: 'Exact returned fragment from the task pinned Wiki snapshot',
    },
  })
}

/**
 * Read a bounded deployment-owned JSON array; no reference data is executed.
 * @param path Configured reference file.
 * @param repoId Only this project's references and page IDs are accepted.
 * @param policy Byte and entry limits applied before returning references.
 * @param signal Cancels file reading.
 * @returns Validated, same-project reference entries.
 */
export async function loadRetrievalReferences(
  path: string,
  repoId: string,
  policy: Pick<EvaluationPolicy, 'referenceBytes' | 'referenceEntries'>,
  signal: AbortSignal,
): Promise<RetrievalReference[]> {
  signal.throwIfAborted()
  const file = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(policy.referenceBytes + 1)
    let length = 0
    while (length < bytes.length) {
      signal.throwIfAborted()
      const read = await file.read(bytes, length, bytes.length - length, null)
      if (!read.bytesRead) break
      length += read.bytesRead
    }
    signal.throwIfAborted()
    if (length > policy.referenceBytes)
      throw new LylflowError(
        'EVALUATION_REFERENCE_LIMIT',
        'Reference file exceeds the configured byte limit',
      )
    let data: unknown
    try {
      data = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(
          bytes.subarray(0, length),
        ),
      )
    } catch (error) {
      throw new LylflowError(
        'EVALUATION_REFERENCE_INVALID',
        'Reference file must contain valid UTF-8 JSON',
        { cause: error },
      )
    }
    const parsed = z
      .array(RetrievalReference)
      .max(policy.referenceEntries)
      .safeParse(data)
    if (!parsed.success)
      throw new LylflowError(
        'EVALUATION_REFERENCE_INVALID',
        'Reference file entries do not match the configured schema or entry limit',
      )
    const prefix = 'projects/repo-' + repoId + '/'
    if (
      parsed.data.some(
        (entry) =>
          entry.repoId !== repoId ||
          entry.expectedPageIds.some((id) => !id.startsWith(prefix)),
      )
    )
      throw new LylflowError(
        'EVALUATION_REFERENCE_INVALID',
        'Reference file contains another project or a foreign page ID',
      )
    return parsed.data
  } finally {
    await file.close()
  }
}

/**
 * Measure distinct injected pages against an exact complete, nonempty reference.
 * @param snapshot Frozen actual input, never a fresh search.
 * @param reference Optional reference; absent or mismatched data yields null rates.
 * @returns Ratios in [0,1]; an empty return has null precision and zero recall.
 */
export function measureRetrieval(
  snapshot: RetrievalSnapshot,
  reference?: RetrievalReference,
): { precision: number | null; recall: number | null; reason: string } {
  const unavailable = (reason: string) => ({
    precision: null,
    recall: null,
    reason,
  })
  if (snapshot.purpose === 'investigation')
    return unavailable(
      'Investigation searches are not historical retrieval evidence',
    )
  if (snapshot.coverage.status !== 'complete')
    return unavailable('Retrieval corpus coverage is not complete')
  if (!reference)
    return unavailable('No reference set is configured for this snapshot')
  if (!snapshot.corpusSnapshotDigest || !reference.corpusSnapshotDigest)
    return unavailable('A verified corpus identity is unavailable')
  if (!reference.complete) return unavailable('Reference set is incomplete')
  if (!reference.referenceVersion.trim())
    return unavailable('Reference set has no version')
  if (
    reference.repoId !== snapshot.repoId ||
    reference.queryDigest !== snapshot.queryDigest ||
    reference.corpusSnapshotDigest !== snapshot.corpusSnapshotDigest ||
    reference.baselineSha !== snapshot.baselineSha
  )
    return unavailable(
      'Reference query, project, baseline or snapshot does not match',
    )
  const expected = new Set(reference.expectedPageIds)
  if (!expected.size) return unavailable('Reference set is empty')
  const actual = new Set(snapshot.injected.map((page) => page.pageId))
  const intersection = [...actual].filter((id) => expected.has(id)).length
  if (!actual.size)
    return {
      precision: null,
      recall: 0,
      reason: 'No pages were returned for injection',
    }
  return {
    precision: intersection / actual.size,
    recall: intersection / expected.size,
    reason: 'Measured against complete reference ' + reference.referenceVersion,
  }
}

/**
 * Persist immutable, chunked retrieval evidence under a task-wide byte/count budget.
 * @param store Evaluation persistence and budgets.
 * @param scope Owning task attempt and business phase; Judge retrieval is excluded.
 * @param snapshot Exact captured input.
 * @returns The task-scoped evidence ID. Limit failures must be reported as process coverage gaps.
 */
export function recordRetrieval(
  store: EvaluationStore,
  scope: z.infer<typeof Scope>,
  snapshot: RetrievalSnapshot,
): string {
  if (snapshot.purpose === 'investigation')
    throw new LylflowError(
      'EVALUATION_RETRIEVAL_INVALID',
      'Investigation searches belong to observations, not historical retrievals',
    )
  if (scope.repoId !== snapshot.repoId)
    throw new LylflowError(
      'EVALUATION_RETRIEVAL_INVALID',
      'Retrieval scope differs from its project',
    )
  const id = scope.attemptId + ':' + snapshot.id
  const collection =
    'evaluation-retrievals:' + scope.repoId + ':' + scope.taskId
  const index =
    'evaluation-retrieval-index:' + scope.repoId + ':' + scope.taskId
  const budgetCollection = 'evaluation-retrieval-budget:' + scope.repoId
  const record = RecordedRetrieval.parse({ id, scope, snapshot })
  const encoded = JSON.stringify(record)
  const bytes = Buffer.byteLength(encoded)
  const recordDigest = hash(encoded)
  return store.transaction(() => {
    const existing = store.records.get(index, id, Index)
    if (existing) {
      if (
        existing.digest !== snapshot.snapshotDigest ||
        existing.recordDigest !== recordDigest
      )
        throw new LylflowError(
          'EVALUATION_RETRIEVAL_INVALID',
          'A retrieval ID cannot identify different evidence',
        )
      return id
    }
    const budget = store.records.get(
      budgetCollection,
      scope.taskId,
      Budget,
    ) ?? { count: 0, bytes: 0 }
    if (
      bytes > store.policy.inputBytes ||
      budget.count >= store.policy.traceCalls ||
      budget.bytes + bytes > store.policy.traceBytes
    )
      throw new LylflowError(
        'EVALUATION_RETRIEVAL_LIMIT',
        'Task retrieval evidence exceeds the configured byte or count limit',
      )
    store.writeChunked(collection, id, record)
    store.records.put(index, id, {
      id,
      digest: snapshot.snapshotDigest,
      recordDigest,
    })
    store.records.put(budgetCollection, scope.taskId, {
      count: budget.count + 1,
      bytes: budget.bytes + bytes,
    })
    return id
  })
}

/**
 * Read one persisted capture through chunk digest validation.
 * @param store Evaluation persistence.
 * @param repoId Owning project.
 * @param taskId Owning task.
 * @param id Task-scoped evidence ID returned by recordRetrieval.
 * @returns Frozen evidence, or undefined when the task has no such capture.
 */
export function readRetrieval(
  store: EvaluationStore,
  repoId: string,
  taskId: string,
  id: string,
): RecordedRetrieval | undefined {
  const record = store.readChunked(
    'evaluation-retrievals:' + repoId + ':' + taskId,
    id,
    RecordedRetrieval,
  )
  if (
    record &&
    (record.id !== id ||
      record.id !== record.scope.attemptId + ':' + record.snapshot.id ||
      record.scope.repoId !== repoId ||
      record.scope.taskId !== taskId)
  )
    throw new LylflowError(
      'EVALUATION_RETRIEVAL_INVALID',
      'Stored retrieval scope differs from its project or task',
    )
  return record
}

/**
 * List the task's captured evidence within its configured count and byte budgets.
 * @param store Evaluation persistence.
 * @param repoId Owning project.
 * @param taskId Owning task.
 * @returns Capture records; the caller selects requirement/disclosure or related purpose explicitly.
 */
export function listRetrievals(
  store: EvaluationStore,
  repoId: string,
  taskId: string,
): RecordedRetrieval[] {
  const rows = store.records.page(
    'evaluation-retrieval-index:' + repoId + ':' + taskId,
    '',
    store.policy.traceCalls,
    Math.max(store.records.maxRecordBytes, store.policy.traceBytes),
  )
  return rows.map((row) => {
    const index = Index.parse(row.value)
    const record = readRetrieval(store, repoId, taskId, index.id)
    if (
      !record ||
      record.snapshot.snapshotDigest !== index.digest ||
      hash(JSON.stringify(record)) !== index.recordDigest
    )
      throw new LylflowError(
        'EVALUATION_RETRIEVAL_INVALID',
        'A retrieval capture is missing or differs from its index',
      )
    return record
  })
}
