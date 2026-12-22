/** Execute one durable GitHub event under the Host background stage budget. */
import { z } from 'zod'
import type { Config } from '../config.ts'
import type { SqliteStore } from '../sqlite-store.ts'
import type { createRunner } from '../runner.ts'
import type { createIntake } from '../intake.ts'
import type { RequirementSubmission, Task } from '../store.ts'
import { taskId, digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import { GitHubFailure, GitHubRateLimit, type GitHubApi } from './api.ts'
import { eligibleIssue, IssueRateLimit } from './issue-source.ts'
import type { Delivery, GitHubInbox } from './inbox.ts'

type Source = ReturnType<ReturnType<typeof createIntake>['register']>
type Services = {
  config: Config
  store: SqliteStore
  sources: Map<string, Source>
  api: Pick<GitHubApi, 'get' | 'request'>
  runner: Pick<ReturnType<typeof createRunner>, 'reviseIssue'>
  refresh: (repoId: string, signal: AbortSignal) => Promise<string | undefined>
}
const intentSchema = z.object({
  taskId: z.string(),
  branch: z.string(),
  repoId: z.string(),
  head: z.string(),
  commit: z.string(),
})
const suiteSchema = z.object({
  id: z.number(),
  head_sha: z.string(),
  head_branch: z.string().nullable(),
  status: z.string(),
  conclusion: z.string().nullable(),
  pull_requests: z
    .array(
      z.object({
        number: z.number(),
        head: z.object({
          sha: z.string(),
          ref: z.string(),
          repo: z.object({ id: z.number() }),
        }),
        base: z.object({ ref: z.string(), repo: z.object({ id: z.number() }) }),
      }),
    )
    .default([]),
})
const pullHead = z.object({
  number: z.number(),
  head: z.object({ ref: z.string(), repo: z.object({ id: z.number() }) }),
  base: z.object({ ref: z.string(), repo: z.object({ id: z.number() }) }),
})

function revise(
  store: SqliteStore,
  task: Task,
  input: RequirementSubmission | undefined,
) {
  const revision = task.revision + 1
  if (task.state === 'queued' && input) {
    store.save({ ...task, input, revision }, task.revision)
  } else if (
    ['queued', 'planning', 'implementing', 'verifying'].includes(task.state) &&
    !task.evidence.quarantined
  ) {
    if (!input) {
      store.save(
        {
          ...task,
          revision,
          state: 'cancelled',
          evidence: { ...task.evidence, issueIneligible: true },
          error: 'Issue closed or required label removed',
        },
        task.revision,
      )
    } else {
      store.put('github-issue-history:' + task.id, String(task.revision), task)
      store.save(
        {
          ...task,
          revision,
          state: 'blocked',
          input,
          resumeAt: 'planning',
          error:
            'Issue edited. Review the new requirement before restarting planning.',
          evidence: { issueChanged: true, checkoutRevision: revision },
        },
        task.revision,
      )
    }
  } else if (task.state === 'publishing') {
    store.save(
      {
        ...task,
        revision,
        state: 'blocked',
        resumeAt: 'publishing',
        error:
          'Issue changed during publication. Reconcile the remote branch and PR before retrying.',
        evidence: { ...task.evidence, publicationUncertain: true },
      },
      task.revision,
    )
  } else {
    store.put('github-issue-notices', task.id, {
      eligible: !!input,
      revision: input?.revision,
      content: input
        ? digest(JSON.stringify([input.title, input.body]))
        : undefined,
    })
  }
}

/** Return the linked task id, or undefined for an irrelevant or stale notification. */
export async function dispatchEvent(
  s: Services,
  d: Delivery,
  signal: AbortSignal,
): Promise<string | undefined> {
  const { store, config, api } = s
  const repo = config.repositories.find(
    (r) =>
      r.repoId === d.repoId &&
      r.projectId === d.projectId &&
      r.sourceId === d.sourceId &&
      r.branch === d.branch,
  )
  const source = s.sources.get(d.sourceId)
  if (!repo || !source)
    throw new LylflowError('GITHUB_ROUTE', 'Event route changed')
  signal.throwIfAborted()
  if (d.event === 'push') {
    if (!repo.knowledgeManifest || d.ref !== 'refs/heads/' + repo.branch) return
    if (d.action === 'deleted')
      throw new LylflowError(
        'BRANCH_DELETED',
        'The target branch was deleted. Verify its replacement.',
      )
    return s.refresh(repo.repoId, signal)
  }
  const number = z.number().int().positive().parse(d.number)
  if (d.event === 'issues') {
    const key = JSON.stringify([repo.repoId, d.delivery])
    const input = await eligibleIssue(
      api,
      repo,
      String(number),
      config.webhook.label,
      signal,
      key,
    )
    signal.throwIfAborted()
    const id = taskId(repo.sourceId, repo.projectId, String(number))
    const task = store.task(id)
    if (!task) {
      if (!input) return
      const result = await source.submit(input, signal)
      if (!result.taskId)
        throw new LylflowError('GITHUB_ROUTE', 'Issue route unavailable')
      return result.taskId
    }
    if (task.target.repoId !== repo.repoId)
      throw new LylflowError('GITHUB_ROUTE', 'Task repository changed')
    if (
      !input ||
      task.input.title !== input.title ||
      task.input.body !== input.body
    )
      await s.runner.reviseIssue(id, (current) => revise(store, current, input))
    return id
  }
  let head = d.ref
  const path = '/repos/' + repo.repository
  let suite: z.infer<typeof suiteSchema> | undefined
  if (d.event === 'check_suite') {
    suite = suiteSchema.parse(
      await api.request(path + '/check-suites/' + number, signal),
    )
    if (
      suite.id !== number ||
      suite.status !== 'completed' ||
      (d.sha && suite.head_sha !== d.sha) ||
      !suite.head_branch
    )
      return
    head = suite.head_branch
  } else if (d.manual) {
    const pr = pullHead.parse(
      await api.request(path + '/pulls/' + number, signal),
    )
    if (
      pr.number !== number ||
      String(pr.head.repo.id) !== repo.repoId ||
      String(pr.base.repo.id) !== repo.repoId ||
      pr.base.ref !== repo.branch
    )
      return
    head = pr.head.ref
  }
  signal.throwIfAborted()
  if (!head) return
  const intent = store.get(
    'branch-intents',
    repo.repoId + '/' + head,
    intentSchema,
  )
  if (
    !intent ||
    intent.head !== head ||
    intent.repoId !== repo.repoId ||
    intent.branch !== repo.branch
  )
    return
  const task = store.task(intent.taskId)
  if (
    !task ||
    task.target.repoId !== repo.repoId ||
    task.target.branch !== repo.branch ||
    task.target.repository !== repo.repository ||
    task.evidence.commit !== intent.commit
  )
    return
  if (suite) {
    const [pr] = suite.pull_requests
    if (
      intent.commit !== suite.head_sha ||
      suite.pull_requests.length !== 1 ||
      !pr ||
      pr.number !== task.evidence.prNumber ||
      String(pr.head.repo.id) !== repo.repoId ||
      String(pr.base.repo.id) !== repo.repoId ||
      pr.head.ref !== intent.head ||
      pr.base.ref !== repo.branch ||
      pr.head.sha !== suite.head_sha
    )
      return
    store.put('github-checks:' + task.id, String(number), suite)
    return task.id
  }
  if (!['publishing', 'awaiting_merge'].includes(task.state)) return
  if (task.state === 'awaiting_merge' && task.evidence.prNumber !== number)
    return
  const prior = store.get(
    'merges',
    task.id,
    z.object({
      action: z.string().optional(),
      prNumber: z.number(),
      sha: z.string().optional(),
    }),
  )
  const preserve = prior?.action === 'closed' && prior.prNumber === number
  store.put('merges', task.id, {
    delivery: d.delivery,
    action: preserve ? 'closed' : d.action,
    sha: preserve ? prior.sha : d.sha,
    repoId: repo.repoId,
    prNumber: number,
  })
  return task.id
}

/** Recovery replays the same business identity if the Host exits after dispatch and before acknowledgement. */
export async function runDelivery(
  inbox: GitHubInbox,
  s: Services,
  stop: AbortSignal,
): Promise<boolean> {
  const delivery = inbox.claim()
  if (!delivery) return false
  const { id, lease } = delivery
  const timeout = AbortSignal.timeout(
    s.config.github.issueWatch.requestTimeoutMs,
  )
  const signal = AbortSignal.any([stop, timeout])
  try {
    const result = await dispatchEvent(s, delivery, signal)
    signal.throwIfAborted()
    inbox.complete(id, lease, result ? 'applied' : 'ignored', result)
  } catch (error) {
    stop.throwIfAborted()
    const code = timeout.aborted
      ? 'TIMEOUT'
      : error instanceof LylflowError
        ? error.code
        : 'GITHUB_EVENT'
    const retryAt =
      error instanceof GitHubRateLimit || error instanceof IssueRateLimit
        ? error.retryAt
        : timeout.aborted ||
            [
              'LYLFLOW_GITHUB_NETWORK',
              'LYLFLOW_FETCH',
              'LYLFLOW_BUSY',
            ].includes(code) ||
            (error instanceof GitHubFailure && error.status >= 500)
          ? Date.now()
          : undefined
    inbox.fail(id, lease, code, retryAt)
  }
  return true
}
