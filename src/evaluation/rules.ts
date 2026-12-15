/** Bounded line comparison and stable identities for immutable evaluation inputs. */
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import type { EvaluationPolicy } from './policy.ts'
import type {
  Candidate,
  EvaluationInput,
  JudgeIdentity,
  LineDifference,
} from './types.ts'

function normalizeLines(value: string): string {
  return value.replace(/\r\n?/g, '\n')
}

/** Calculate line changes using a linear-memory longest common subsequence.
 * @param previous Previous Markdown, or null for a new page.
 * @param next Complete candidate Markdown; code whitespace is significant.
 * @returns Added/removed line counts, percentage changed and exact normalized equality.
 */
export function computeLineDifference(
  previous: string | null,
  next: string,
): LineDifference {
  const oldText = normalizeLines(previous ?? '')
  const newText = normalizeLines(next)
  if (oldText === newText)
    return { added: 0, removed: 0, ratio: 0, identical: true }
  const before = oldText === '' ? [] : oldText.split('\n')
  const after = newText === '' ? [] : newText.split('\n')
  let start = 0
  while (
    start < before.length &&
    start < after.length &&
    before[start] === after[start]
  )
    start++
  let beforeEnd = before.length
  let afterEnd = after.length
  while (
    beforeEnd > start &&
    afterEnd > start &&
    before[beforeEnd - 1] === after[afterEnd - 1]
  ) {
    beforeEnd--
    afterEnd--
  }
  const oldCount = beforeEnd - start
  const newCount = afterEnd - start
  // A fixed comparison ceiling prevents adversarial quadratic CPU use independently of deployment byte limits.
  if (oldCount * newCount > 8_000_000)
    throw new LylflowError(
      'EVALUATION_INPUT_LIMIT',
      'Line comparison exceeds the operation budget',
    )
  const columns = oldCount < newCount ? before : after
  const rows = oldCount < newCount ? after : before
  const columnCount = Math.min(oldCount, newCount)
  const rowCount = Math.max(oldCount, newCount)
  const lengths = new Uint32Array(columnCount + 1)
  for (let row = 0; row < rowCount; row++) {
    let diagonal = 0
    for (let column = 1; column <= columnCount; column++) {
      const above = lengths[column]!
      lengths[column] =
        rows[start + row] === columns[start + column - 1]
          ? diagonal + 1
          : Math.max(above, lengths[column - 1]!)
      diagonal = above
    }
  }
  const common = start + (before.length - beforeEnd) + lengths[columnCount]!
  const added = after.length - common
  const removed = before.length - common
  return {
    added,
    removed,
    ratio:
      (100 * (added + removed)) / Math.max(1, before.length + after.length),
    identical: false,
  }
}

/** Hash semantic candidate content without task or attempt identities.
 * @param candidate Complete candidate content before generated admission metadata.
 * @returns SHA-256 of title, LF-normalized Markdown and immutable source references.
 */
export function candidateDigest(candidate: Candidate): string {
  return stableDigest({
    title: candidate.title,
    body: normalizeLines(candidate.body),
    sourceRefs: candidate.sourceRefs,
  })
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

function canonical(value: Json): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value !== null && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonical(value[key]!))
        .join(',') +
      '}'
    )
  return JSON.stringify(value)
}

/** Hash canonical JSON, sorting object keys while retaining array order and text exactly.
 * @param value Finite JSON data without undefined values.
 * @returns SHA-256 of canonical UTF-8 JSON.
 */
export function stableDigest(value: Json): string {
  return digest(canonical(value))
}

/** Bind evidence, policy and actual model to one deterministic evaluation identity.
 * @param input Immutable candidate and evidence snapshot.
 * @param policy Fully resolved deployment policy.
 * @param judge Actual provider and model, fixed before assessment.
 * @returns SHA-256 independent of object-property insertion order.
 */
export function evaluationFingerprint(
  input: EvaluationInput,
  policy: EvaluationPolicy,
  judge: JudgeIdentity,
): string {
  const model = {
    provider: judge.provider,
    model: judge.model,
    ...(judge.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: judge.reasoningEffort }),
  }
  return stableDigest({ input, policy, judge: model })
}

/** Bind the immutable request to the final investigation evidence.
 * @param requestFingerprint Candidate, policy, model and initial evidence identity.
 * @param investigationDigest Complete investigation ledger identity.
 * @returns Final report identity.
 */
export function reportFingerprint(
  requestFingerprint: string,
  investigationDigest: string,
): string {
  return stableDigest({ requestFingerprint, investigationDigest })
}
