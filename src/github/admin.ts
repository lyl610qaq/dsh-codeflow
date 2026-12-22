/** Authenticated, single-owner management actions scoped by the selected knowledge base. */
import { z } from 'zod'
import type { Config } from '../config.ts'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import type { GitHubInbox } from './inbox.ts'

const action = {
  reason: z.string().trim().min(1).max(240),
  key: z.string().trim().min(1).max(128),
}
const replay = z.strictObject({
  ...action,
  id: z.string().regex(/^[1-9]\d*$/),
  attempts: z.number().int().nonnegative(),
})
const reconcile = z.union([
  z.strictObject({ ...action, event: z.literal('push') }),
  z.strictObject({
    ...action,
    event: z.enum(['issues', 'pull_request', 'check_suite']),
    number: z.number().int().positive(),
  }),
])
type Request = {
  config: Config
  repo: string
  inbox?: GitHubInbox
  path: string
  method?: string
  input: unknown
  cursor?: string
  wake(): void
}

/** Only expose curated receipts. A reconciliation re-reads one configured object remotely. */
export function manageEvents({
  config,
  inbox,
  repo,
  path,
  method,
  input,
  cursor,
  wake,
}: Request) {
  const target = config.repositories.find(
    (r) => r.repoId === repo && config.github.sourceIds.includes(r.sourceId),
  )
  if (method === 'GET' && path === '/github/events') {
    if (!target || !inbox)
      return { ok: true, mode: 'legacy', items: [], status: null }
    return {
      ok: true,
      mode: 'webhook',
      ...inbox.list(repo, config.limits.pageRows, cursor),
      status: inbox.status(repo),
    }
  }
  if (!target || !inbox || method !== 'POST')
    throw new LylflowError(
      'FORBIDDEN',
      'GitHub event management is unavailable for this project',
    )
  const actor = 'local-owner'
  if (path === '/github/events/replay') {
    const body = replay.parse(input)
    if (
      !inbox.replay(repo, body.id, actor, body.reason, body.key, body.attempts)
    )
      throw new LylflowError(
        'STALE',
        'Delivery is not eligible for replay. Refresh the event list.',
      )
  } else if (path === '/github/reconcile') {
    const body = reconcile.parse(input)
    const { branch, projectId, sourceId } = target
    if (body.event === 'push' && !target.knowledgeManifest)
      throw new LylflowError(
        'INPUT',
        'Select a project with a knowledge manifest',
      )
    const result = inbox.enqueue({
      sourceId,
      repoId: repo,
      projectId,
      branch,
      actor,
      manual: true,
      event: body.event,
      reason: body.reason,
      ...(body.event === 'push'
        ? { ref: 'refs/heads/' + branch }
        : { number: body.number }),
      delivery: 'manual:' + body.key,
      digest: digest(
        JSON.stringify([actor, body, sourceId, repo, projectId, branch]),
      ),
      action: 'reconcile',
    })
    if (result === 'conflict')
      throw new LylflowError(
        'STALE',
        'Operation key was already used for another request',
      )
    if (result === 'full')
      throw new LylflowError('OVERLOAD', 'GitHub inbox capacity exhausted')
  } else throw new LylflowError('NOT_FOUND', 'Unknown GitHub operation')
  wake()
  return { ok: true }
}
