/** GitHub Issue normalization uses repository IDs rather than caller paths. */
import { z } from 'zod'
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
