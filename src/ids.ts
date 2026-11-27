/** Stable plugin identities and content digests. */
import { createHash } from 'node:crypto'
export type TaskId = string & { readonly __taskId: unique symbol }
/** @returns A deterministic task identity scoped to its source. */
export function taskId(
  source: string,
  project: string,
  requirement: string,
): TaskId {
  return digest(JSON.stringify([source, project, requirement])) as TaskId
}
/** @returns The SHA-256 of UTF-8 content. */
export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}
