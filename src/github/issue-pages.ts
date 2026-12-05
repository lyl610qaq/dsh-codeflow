/** Issue pagination caches only fully processed pages, within a one-page byte budget. */
import { LylflowError } from '../error.ts'
import type { GitHubApi } from './api.ts'
export type IssuePage = {
  kind: 'page'
  items: unknown[]
  next: string | null
  serverDate: string
  etag?: string
}
export type IssuePageResponse =
  | IssuePage
  | { kind: 'rate-limited'; retryAt: number }
export class IssuePages {
  private cache: { url: string; page: IssuePage } | undefined
  constructor(readonly api: GitHubApi) {}
  query(repository: string, label: string, since?: string): string {
    const url = new URL(this.api.url('/repos/' + repository + '/issues'))
    for (const [key, value] of Object.entries({
      state: 'open',
      labels: label,
      sort: 'updated',
      direction: 'asc',
      per_page: '100',
      ...(since ? { since } : {}),
    }))
      url.searchParams.set(key, value)
    return url.href
  }
  commit(url: string, page: IssuePage): void {
    this.cache = { url, page }
  }
  async get(url: string, signal: AbortSignal): Promise<IssuePageResponse> {
    const cached = this.cache?.url === url ? this.cache.page : undefined
    let response = await this.api.get(url, signal, cached?.etag)
    if (response.status === 304) {
      if (cached)
        return {
          ...cached,
          serverDate: response.headers.get('date') ?? cached.serverDate,
        }
      response = await this.api.get(url, signal)
    }
    if (response.status === 429)
      return { kind: 'rate-limited', retryAt: response.retryAt }
    if (response.status !== 200 || !Array.isArray(response.value))
      throw new LylflowError(
        'GITHUB_RESPONSE',
        'GitHub Issue list must contain an array',
      )
    if (response.value.length > 100)
      throw new LylflowError(
        'GITHUB_LIMIT',
        'GitHub Issue page exceeds 100 entries',
      )
    const date = response.headers.get('date')
    if (!date || !Number.isFinite(Date.parse(date)))
      throw new LylflowError(
        'GITHUB_DATE',
        'GitHub server date is missing; scan watermark was not advanced',
      )
    let next: string | null = null
    for (const link of (response.headers.get('link') ?? '').split(
      /,(?=\s*<)/,
    )) {
      if (!link.trim()) continue
      const match = /^\s*<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(link)
      if (!match)
        throw new LylflowError(
          'GITHUB_LINK',
          'GitHub returned an invalid pagination Link',
        )
      const safe = this.api.url(new URL(match[1]!, url).href)
      if (match[2]!.split(' ').includes('next')) next = safe
    }
    const etag = response.headers.get('etag')
    return {
      kind: 'page',
      items: response.value,
      next,
      serverDate: new Date(date).toISOString(),
      ...(etag ? { etag } : {}),
    }
  }
}
