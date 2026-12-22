/** Draft publication and authoritative PR identity validation. */
import { z } from 'zod'
import { LylflowError } from '../error.ts'
import type { GitHubApi } from './api.ts'
export const Pull = z.object({
  number: z.number().int(),
  merged: z.boolean().optional(),
  changed_files: z.number().int().nonnegative().optional(),
  merge_commit_sha: z.string().nullable().optional(),
  state: z.string(),
  head: z.object({
    ref: z.string(),
    sha: z.string().optional(),
    repo: z.object({ id: z.number().int() }),
  }),
  base: z.object({ ref: z.string(), repo: z.object({ id: z.number().int() }) }),
})
export function verifyPull(
  raw: unknown,
  target: {
    repoId: string
    branch: string
    head: string
    verifiedHeadSha: string
    prNumber?: number
  },
) {
  const pr = Pull.parse(raw)
  if (
    String(pr.head.repo.id) !== target.repoId ||
    String(pr.base.repo.id) !== target.repoId ||
    pr.head.ref !== target.head ||
    pr.base.ref !== target.branch ||
    pr.head.sha !== target.verifiedHeadSha ||
    (target.prNumber !== undefined && target.prNumber !== pr.number)
  )
    throw new LylflowError(
      'PR_IDENTITY',
      'PR does not match its publication intent',
    )
  return pr
}

/** Reconcile an existing PR before repeating credentialed transport. */
export async function publishDraft(
  api: Pick<GitHubApi, 'request'>,
  push: () => Promise<void>,
  target: {
    repoId: string
    repository: string
    head: string
    branch: string
    title: string
    body: string
    verifiedHeadSha: string
  },
  signal: AbortSignal,
) {
  const path = '/repos/' + target.repository + '/pulls'
  const query =
    '?state=all&head=' +
    encodeURIComponent(target.repository.split('/')[0] + ':' + target.head) +
    '&base=' +
    encodeURIComponent(target.branch)
  const existing = z
    .array(z.unknown())
    .parse(await api.request(path + query, signal))
  if (existing.length > 1)
    throw new LylflowError(
      'PR_IDENTITY',
      'Multiple PRs match publication intent',
    )
  if (existing[0]) return verifyPull(existing[0], target)
  await push()
  signal.throwIfAborted()
  return verifyPull(
    await api.request(path, signal, 'POST', {
      title: target.title,
      body: target.body,
      head: target.head,
      base: target.branch,
      draft: true,
    }),
    target,
  )
}
