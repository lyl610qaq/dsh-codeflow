/** GitHub Issue normalization uses repository IDs rather than caller paths. */
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { LylflowError } from '../error.ts'
import type { SqliteStore } from '../sqlite-store.ts'
import type { GitHubApi } from './api.ts'
import type { Route, RequirementSubmission } from '../store.ts'
export const IssueEvent = z.object({
  action: z.string(),
  repository: z.object({ id: z.number().int(), full_name: z.string() }),
  label: z.object({ name: z.string() }).optional(),
  issue: z
    .object({
      number: z.number().int(),
      state: z.string(),
      title: z.string(),
      body: z.string().nullable(),
      updated_at: z.string(),
      html_url: z.url(),
      labels: z
        .array(z.union([z.string(), z.object({ name: z.string() })]))
        .default([]),
      pull_request: z.unknown().optional(),
    })
    .optional(),
  pull_request: z
    .object({
      number: z.number().int(),
      head: z.object({
        ref: z.string(),
        repo: z.object({ id: z.number().int() }),
      }),
      base: z.object({
        ref: z.string(),
        repo: z.object({ id: z.number().int() }),
      }),
    })
    .optional(),
})
export const Issue = IssueEvent.shape.issue.unwrap()
/** Re-read current eligibility immediately before durable intake. */
export async function eligibleIssue(
  api: Pick<GitHubApi, 'get'>,
  route: Route,
  number: string,
  label: string,
  signal: AbortSignal,
  delivery?: string,
): Promise<RequirementSubmission | undefined> {
  const response = await api.get(
    '/repos/' + route.repository + '/issues/' + encodeURIComponent(number),
    signal,
  )
  if (response.status === 429) throw new IssueRateLimit(response.retryAt)
  if (response.status !== 200)
    throw new LylflowError(
      'GITHUB_RESPONSE',
      'Current Issue read returned no body',
    )
  const issue = Issue.parse(response.value)
  if (String(issue.number) !== number)
    throw new LylflowError(
      'GITHUB_IDENTITY',
      'Current Issue number differs from requested number',
    )
  if (
    issue.pull_request !== undefined ||
    issue.state !== 'open' ||
    !issue.labels.some(
      (row) => (typeof row === 'string' ? row : row.name) === label,
    )
  )
    return
  const input = normalizeIssue(
    {
      action: 'observed',
      repository: { id: Number(route.repoId), full_name: route.repository },
      issue,
    },
    delivery ?? '',
  )!
  input.sourceProjectId = route.projectId
  if (!delivery)
    input.deliveryKey = [
      'poll',
      route.repoId,
      number,
      issue.updated_at,
      createHash('sha256')
        .update(JSON.stringify({ ...input, deliveryKey: undefined }))
        .digest('hex'),
    ].join(':')
  return input
}
export class IssueRateLimit extends LylflowError {
  constructor(readonly retryAt: number) {
    super(
      'GITHUB_RATE_LIMIT',
      'GitHub rate limit reached; scan will resume after the reset time',
    )
  }
}
/** Webhook hints share the polling eligibility read and durable source handle. */
export async function acceptIssueEvent(
  api: GitHubApi,
  route: Route,
  event: z.infer<typeof IssueEvent>,
  delivery: string,
  label: string,
  source: {
    submit(
      input: RequirementSubmission,
      signal?: AbortSignal,
    ): Promise<{ kind: 'accepted' | 'duplicate' | 'unmapped' }>
  },
  signal: AbortSignal,
  wake?: () => void,
): Promise<boolean> {
  if (String(event.repository.id) !== route.repoId) return false
  if (event.action === 'edited') {
    wake?.()
    return false
  }
  if (
    !event.issue ||
    !['opened', 'reopened', 'labeled'].includes(event.action) ||
    (event.action === 'labeled' && event.label?.name !== label)
  )
    return false
  const input = await eligibleIssue(
    api,
    route,
    String(event.issue.number),
    label,
    signal,
    delivery,
  )
  if (!input) return false
  signal.throwIfAborted()
  const result = await source.submit(input, signal)
  if (result.kind === 'unmapped')
    throw new LylflowError(
      'GITHUB_UNMAPPED',
      'GitHub Issue source route is unavailable',
    )
  return true
}
export function normalizeIssue(
  event: z.infer<typeof IssueEvent>,
  delivery: string,
): RequirementSubmission | undefined {
  const issue = event.issue
  if (!issue) return
  return {
    sourceProjectId: String(event.repository.id),
    externalRequirementId: String(issue.number),
    revision: issue.updated_at,
    deliveryKey: delivery,
    title: issue.title,
    body: issue.body ?? '',
    sourceUrl: issue.html_url,
  }
}
export function githubIssueReader(api: GitHubApi, routes: Route[]) {
  return async (
    project: string,
    requirement: string,
    signal = new AbortController().signal,
  ): Promise<RequirementSubmission> => {
    const route = routes.find((row) => row.projectId === project)
    if (!route) throw Error('Source project is no longer configured')
    const value = await api.request(
      '/repos/' +
        route.repository +
        '/issues/' +
        encodeURIComponent(requirement),
      signal,
    )
    const issue = IssueEvent.shape.issue.unwrap().parse(value)
    return normalizeIssue(
      {
        action: 'refresh',
        repository: { id: Number(route.repoId), full_name: route.repository },
        issue,
      },
      'refresh-' + issue.updated_at,
    )!
  }
}
export function acceptMerge(
  store: SqliteStore,
  event: z.infer<typeof IssueEvent>,
): boolean {
  const pr = event.pull_request
  if (!pr) return false
  const intent = store.get(
    'branch-intents',
    String(event.repository.id) + '/' + pr.head.ref,
    z.object({ taskId: z.string(), repoId: z.string(), branch: z.string() }),
  )
  if (
    !intent ||
    pr.head.repo.id !== event.repository.id ||
    pr.base.repo.id !== event.repository.id ||
    pr.base.ref !== intent.branch
  )
    return false
  store.put('merges', intent.taskId, {
    repoId: String(event.repository.id),
    prNumber: pr.number,
  })
  return true
}
