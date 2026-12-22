/** Verify the original bytes and commit a minimal delivery before acknowledging GitHub. */
import { createHash } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { z } from 'zod'
import type { Config } from '../config.ts'
import { LylflowError } from '../error.ts'
import { verifyEvent } from './webhook.ts'
import type { Delivery, GitHubInbox } from './inbox.ts'

const number = z.number().int().positive()
const repo = z.object({ id: number })
const base = z.object({
  repository: repo.extend({ full_name: z.string() }),
  action: z.string().optional(),
})
const sha = z.string().regex(/^[a-f0-9]{40}$/)
const side = z.object({
  ref: z.string().min(1).max(255),
  repo: repo.nullable(),
})
const pull = z.object({
  pull_request: z.object({ number, head: side.extend({ sha }), base: side }),
})
const issue = z.object({
  issue: z.object({ number }),
  label: z.object({ name: z.string() }).optional(),
})
const suite = z.object({ check_suite: z.object({ id: number, head_sha: sha }) })
const push = z.object({ ref: z.string(), after: sha, deleted: z.boolean() })
const types = z.enum(['issues', 'pull_request', 'push', 'check_suite'])

/** Return the HTTP response status. No remote operations run in this handler. */
export function receiveDelivery(
  config: Config,
  inbox: Pick<GitHubInbox, 'enqueue' | 'prior'>,
  headers: IncomingHttpHeaders,
  body: Buffer,
  secret: string,
  expires = Infinity,
): number {
  const name = headers['x-github-event'],
    delivery = headers['x-github-delivery'],
    signature = headers['x-hub-signature-256']
  if (typeof signature !== 'string') return 401
  if (
    headers['content-type']?.split(';')[0]?.trim().toLowerCase() !==
    'application/json'
  )
    return 415
  if (
    typeof name !== 'string' ||
    !/^[a-z_]+$/.test(name) ||
    typeof delivery !== 'string' ||
    !z.guid().safeParse(delivery).success
  )
    return 400
  let raw: unknown
  try {
    raw = verifyEvent(body, signature, secret, config.webhook.maxBody)
  } catch (error) {
    if (error instanceof LylflowError)
      return error.code === 'LYLFLOW_SIGNATURE' ? 401 : 413
    return 400
  }
  const event = types.safeParse(name).data
  const route = base.safeParse(raw).data
  if (!route) return event ? 400 : 204
  const target = config.repositories.find(
    (r) =>
      config.github.sourceIds.includes(r.sourceId) &&
      r.repoId === String(route.repository.id) &&
      r.repository.toLowerCase() === route.repository.full_name.toLowerCase(),
  )
  if (!target) return 204
  const { repoId, sourceId, projectId, branch } = target
  const digest = createHash('sha256').update(body).digest('hex')
  const prior = inbox.prior(sourceId, repoId, delivery, name, digest)
  if (prior) return prior === 'conflict' ? 409 : 200
  if (!event) return 204
  const action = event === 'push' ? 'push' : route.action
  if (!action) return 400
  const row: Delivery = {
    repoId,
    sourceId,
    projectId,
    branch,
    event,
    action,
    delivery,
    digest,
  }
  switch (event) {
    case 'issues': {
      if (
        ![
          'opened',
          'reopened',
          'edited',
          'closed',
          'labeled',
          'unlabeled',
        ].includes(action)
      )
        return 204
      const data = issue.safeParse(raw).data
      if (!data) return 400
      if (action === 'labeled' || action === 'unlabeled') {
        if (!data.label) return 400
        if (data.label.name !== config.webhook.label) return 204
      }
      row.number = data.issue.number
      break
    }
    case 'pull_request': {
      if (!['closed', 'reopened', 'synchronize'].includes(action)) return 204
      const pr = pull.safeParse(raw).data?.pull_request
      if (!pr) return 400
      if (
        pr.base.repo?.id !== route.repository.id ||
        pr.head.repo?.id !== route.repository.id ||
        pr.base.ref !== branch
      )
        return 204
      row.number = pr.number
      row.ref = pr.head.ref
      row.sha = pr.head.sha
      break
    }
    case 'check_suite': {
      if (action !== 'completed') return 204
      const data = suite.safeParse(raw).data?.check_suite
      if (!data) return 400
      row.number = data.id
      row.sha = data.head_sha
      break
    }
    case 'push': {
      const data = push.safeParse(raw).data
      if (!data) return 400
      if (!target.knowledgeManifest || data.ref !== 'refs/heads/' + branch)
        return 204
      row.ref = data.ref
      row.sha = data.after
      if (data.deleted) row.action = 'deleted'
      break
    }
  }
  if (performance.now() >= expires) return 503
  try {
    return { accepted: 202, duplicate: 200, conflict: 409, full: 429 }[
      inbox.enqueue(row)
    ]
  } catch (error) {
    if (error instanceof Error) return 503
    throw error
  }
}
