/** Explicit, owner-only recovery. Neither operation is invoked by startup or the runner timer. */
import { z } from 'zod'
import type { GitHubApi } from './api.ts'
import { IssuePages } from './issue-pages.ts'
import { eligibleIssue, IssueRateLimit } from './issue-source.ts'
import type { GitHubInbox } from './inbox.ts'
import type { SqliteStore } from '../sqlite-store.ts'
import type { Config } from '../config.ts'
import { LylflowError } from '../error.ts'
import { taskId, digest } from '../ids.ts'

type Access = {
  store: SqliteStore
  config: Config
  api: GitHubApi
  signal: AbortSignal
  actor: string
}
const progress = z.object({
  phase: z.enum(['tasks', 'issues', 'done']),
  cursor: z.string(),
  route: z.string(),
  actor: z.string(),
  pages: z.number().int().nonnegative(),
})
const running = new WeakSet<SqliteStore>()

/** Advance one bounded page. Repeating a page after an interruption reuses its event keys. */
export async function cutover({
  store,
  config,
  api,
  target,
  inbox,
  actor,
  signal,
}: Access & { target: Config['repositories'][number]; inbox: GitHubInbox }) {
  if (running.has(store))
    throw new LylflowError('BUSY', 'A cutover page is already running')
  const { repoId, sourceId, projectId, repository, branch } = target
  const pages = new IssuePages(api)
  const query = pages.query(repository, config.webhook.label)
  const route = digest(
    JSON.stringify([
      sourceId,
      projectId,
      repoId,
      branch,
      query,
      target.knowledgeManifest,
    ]),
  )
  const state =
    store.get('github-cutover', repoId, progress) ??
    progress.parse({ phase: 'tasks', cursor: '', route, actor, pages: 0 })
  if (state.route !== route)
    throw new LylflowError(
      'GITHUB_ROUTE',
      'Cutover route changed. Reconcile affected objects individually.',
    )
  if (state.phase === 'done') return state
  running.add(store)
  function add(event: 'issues' | 'pull_request' | 'push', number?: number) {
    const key = digest(JSON.stringify([route, event, number]))
    const result = inbox.enqueue({
      sourceId,
      repoId,
      projectId,
      branch,
      event,
      number,
      action: 'reconcile',
      delivery: 'cutover:' + key,
      digest: key,
      manual: true,
      actor,
      reason: 'Initial webhook cutover',
      ref: event === 'push' ? 'refs/heads/' + branch : undefined,
    })
    if (result === 'full' || result === 'conflict')
      throw new LylflowError(
        'OVERLOAD',
        'Cutover cannot persist a delivery. Check inbox capacity.',
      )
  }
  try {
    signal.throwIfAborted()
    if (state.phase === 'tasks') {
      const rows = store
        .prepare(
          `SELECT id FROM records WHERE collection='tasks' AND id>? AND json_extract(value,'$.target.repoId')=? AND json_extract(value,'$.state') NOT IN ('completed','cancelled') ORDER BY id LIMIT ?`,
        )
        .all(state.cursor, repoId, config.limits.pageRows)
      for (const row of rows) {
        const task = store.task(String(row.id))!
        const issue = task.input.externalRequirementId
        if (
          task.target.sourceId === sourceId &&
          /^\d+$/.test(issue) &&
          task.id === taskId(sourceId, projectId, issue)
        )
          add('issues', Number(issue))
        if (task.state === 'awaiting_merge')
          add(
            'pull_request',
            z.number().int().positive().parse(task.evidence.prNumber),
          )
        state.cursor = task.id
      }
      if (rows.length < config.limits.pageRows) {
        if (target.knowledgeManifest) add('push')
        state.phase = 'issues'
        state.cursor = query
      }
    } else {
      const current = new URL(state.cursor)
      const expected = new URL(query)
      if (
        current.origin !== expected.origin ||
        current.pathname !== expected.pathname
      )
        throw new LylflowError('GITHUB_LINK', 'Unexpected cutover page')
      const page = await pages.get(state.cursor, signal)
      if (page.kind === 'rate-limited') throw new IssueRateLimit(page.retryAt)
      signal.throwIfAborted()
      for (const item of page.items) {
        const row = z
          .object({
            number: z.number().int().positive(),
            pull_request: z.unknown().optional(),
          })
          .parse(item)
        if (row.pull_request === undefined) add('issues', row.number)
      }
      if (page.next === state.cursor)
        throw new LylflowError('GITHUB_LINK', 'Cutover paging did not advance')
      state.cursor = page.next ?? ''
      if (!page.next) state.phase = 'done'
    }
    state.pages++
    store.put('github-cutover', repoId, state)
    return state
  } finally {
    running.delete(store)
  }
}

/** Only a cancellation caused by loss of eligibility before publication can be restored. */
export async function restoreIssue({
  store,
  config,
  api,
  id,
  revision,
  actor,
  reason,
  signal,
}: Access & { id: string; revision: number; reason: string }) {
  const task = store.task(id)
  if (
    !task ||
    task.revision !== revision ||
    task.state !== 'cancelled' ||
    task.evidence.issueIneligible !== true ||
    task.evidence.quarantined ||
    task.evidence.prNumber ||
    !reason.trim() ||
    reason.length > 240
  )
    throw new LylflowError(
      'STALE',
      'Check the cancelled Issue task revision and recovery reason',
    )
  const route = config.repositories.find(
    (r) =>
      r.sourceId === task.target.sourceId &&
      r.repoId === task.target.repoId &&
      r.projectId === task.target.projectId &&
      r.branch === task.target.branch &&
      r.repository === task.target.repository,
  )
  if (!route || !config.github.sourceIds.includes(route.sourceId))
    throw new LylflowError('GITHUB_ROUTE', 'Source route changed')
  const input = await eligibleIssue(
    api,
    route,
    task.input.externalRequirementId,
    config.webhook.label,
    signal,
    task.input.deliveryKey,
  )
  signal.throwIfAborted()
  if (!input)
    throw new LylflowError(
      'GITHUB_ISSUE',
      'Open the Issue and confirm the required label before recovery',
    )
  store.transaction(() => {
    if (store.task(id)?.revision !== revision)
      throw new LylflowError('STALE', 'Task revision changed')
    store.put('github-issue-history:' + id, String(revision), task)
    store.put('github-issue-recovery:' + id, String(revision), {
      actor,
      reason,
      at: Date.now(),
    })
    store.put('tasks', id, {
      ...task,
      state: 'queued',
      revision: revision + 1,
      input,
      evidence: { checkoutRevision: revision + 1 },
      nextAt: 0,
      attempts: 0,
      error: undefined,
      resumeAt: undefined,
    })
  })
}
