/** Exact-revision holds keep unreviewed external conflict edits out of retrieval. */
import { z } from 'zod'
import type { SqliteStore } from '../sqlite-store.ts'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'

export const PageEligibility = z.object({
  repoId: z.string(),
  pageId: z.string(),
  allowedDigest: z.string().nullable(),
  allowedGeneration: z.number().int().nonnegative().nullable(),
  operationId: z.string().nullable(),
  blockedDigest: z.string().nullable(),
  reason: z.string(),
  decision: z
    .object({
      operationId: z.string(),
      digest: z.string(),
      generation: z.number().int().nonnegative(),
      accepted: z.boolean(),
    })
    .optional(),
})
export type PageEligibility = z.infer<typeof PageEligibility>

function assertProject(repoId: string, pageId: string): void {
  if (!pageId.startsWith('projects/repo-' + repoId + '/'))
    throw new LylflowError(
      'PROJECT',
      'Page eligibility belongs to another project',
    )
}
function load(store: SqliteStore, repoId: string, pageId: string) {
  assertProject(repoId, pageId)
  return store.get('evaluation-eligibility:' + repoId, pageId, PageEligibility)
}

/** Register the original usable revision before an automatic conflict is exposed.
 * @param store - Shared Host records; callers may own a transaction.
 * @param hold - Pending operation and exact original allowed revision.
 */
export function holdPageRevision(
  store: SqliteStore,
  hold: PageEligibility,
): void {
  const current = load(store, hold.repoId, hold.pageId)
  if (current?.operationId && JSON.stringify(current) !== JSON.stringify(hold))
    throw new LylflowError(
      'STALE',
      'A different evaluation decision already holds this page',
    )
  store.put('evaluation-eligibility:' + hold.repoId, hold.pageId, hold)
}

/** Release only the owning decision, retaining rejected digests as separate bounded records.
 * @param store - Shared Host records; callers may own a transaction.
 * @param result - Exact evaluated file revision and persistent operation identity.
 */
export function releasePageHold(
  store: SqliteStore,
  result: {
    repoId: string
    pageId: string
    operationId: string
    digest: string
    generation: number
    accepted: boolean
  },
): void {
  const current = load(store, result.repoId, result.pageId)
  const decision = {
    operationId: result.operationId,
    digest: result.digest,
    generation: result.generation,
    accepted: result.accepted,
  }
  if (current?.operationId !== result.operationId) {
    if (
      !current?.operationId &&
      current?.decision &&
      JSON.stringify(current.decision) === JSON.stringify(decision)
    )
      return
    throw new LylflowError(
      'STALE',
      'Evaluation hold no longer belongs to this decision',
    )
  }
  if (!result.accepted)
    store.put(
      'evaluation-denied:' + result.repoId + ':' + digest(result.pageId),
      result.digest,
      { operationId: result.operationId, generation: result.generation },
    )
  store.put('evaluation-eligibility:' + result.repoId, result.pageId, {
    ...current,
    operationId: null,
    blockedDigest: result.accepted ? null : result.digest,
    reason: result.accepted
      ? 'Selected revision passed evaluation.'
      : 'Selected revision was rejected by evaluation.',
    decision,
  })
}

/** Explain a held or rejected exact page version to indexing and the document UI.
 * @param store - Shared Host records.
 * @param repoId - Owning repository identity.
 * @param pageId - Project-scoped page identifier.
 * @param revisionDigest - Actual file digest being considered.
 * @param generation - Actual provider generation being considered.
 * @returns Pending or rejected when indexing is forbidden, otherwise undefined.
 */
export function evaluationRevisionStatus(
  store: SqliteStore,
  repoId: string,
  pageId: string,
  revisionDigest: string,
  generation: number,
): 'pending' | 'rejected' | undefined {
  const eligibility = load(store, repoId, pageId)
  if (
    store.get(
      'evaluation-denied:' + repoId + ':' + digest(pageId),
      revisionDigest,
      z.object({ operationId: z.string(), generation: z.number() }),
    )
  )
    return 'rejected'
  if (
    eligibility?.operationId &&
    (eligibility.allowedDigest !== revisionDigest ||
      eligibility.allowedGeneration !== generation)
  )
    return 'pending'
  return undefined
}

/** Check one revision without granting evaluation approval to unrelated manual edits.
 * @param store - Shared Host records.
 * @param repoId - Owning repository identity.
 * @param pageId - Project-scoped page identifier.
 * @param revisionDigest - Actual file digest being considered.
 * @param generation - Actual provider generation being considered.
 * @returns Whether this exact revision is eligible for indexing and recall.
 */
export function canIndexRevision(
  store: SqliteStore,
  repoId: string,
  pageId: string,
  revisionDigest: string,
  generation: number,
): boolean {
  return (
    evaluationRevisionStatus(
      store,
      repoId,
      pageId,
      revisionDigest,
      generation,
    ) === undefined
  )
}
