/** Serialized, restartable Issue supervision. Owners close this before source/storage. */
import type { Config } from '../config.ts'
import { LylflowError } from '../error.ts'
import type { SqliteStore } from '../sqlite-store.ts'
import type { Route, RequirementSubmission } from '../store.ts'
import { GitHubFailure, type GitHubApi } from './api.ts'
import { IssuePages } from './issue-pages.ts'
import { eligibleIssue, Issue, IssueRateLimit } from './issue-source.ts'
import { WatchState } from './issue-watch-state.ts'
import { z } from 'zod'
type Options = {
  api: GitHubApi
  store: SqliteStore
  route: Route
  label: string
  config: Config['github']['issueWatch']
  source: {
    submit(
      input: RequirementSubmission,
      signal?: AbortSignal,
    ): Promise<{ kind: 'accepted' | 'duplicate' | 'unmapped' }>
  }
  now?: () => number
  report?: (error: unknown) => void
  wake?: () => void
}
export class IssueWatch {
  private state: WatchState
  private durable: WatchState
  private readonly pages: IssuePages
  private readonly key: string
  private readonly controller = new AbortController()
  private inflight: Promise<void> | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private validated = false
  private started = false
  private readonly now: () => number
  constructor(private readonly options: Options) {
    this.key = JSON.stringify([options.route.sourceId, options.route.projectId])
    this.now = options.now ?? Date.now
    this.pages = new IssuePages(options.api)
    this.state = options.store.get(
      'github-issue-watch',
      this.key,
      WatchState,
    ) ?? {
      version: 1,
      sourceId: options.route.sourceId,
      projectId: options.route.projectId,
      watermark: null,
      sweep: null,
      lastSuccessAt: null,
      lastFullScanAt: null,
      nextPollAt: 0,
      failures: 0,
      lastError: null,
      halted: false,
    }
    // Configuration has been revalidated by a fresh composition; fatal errors may be retried.
    this.state.halted = false
    this.durable = structuredClone(this.state)
  }
  status() {
    return {
      ...structuredClone(this.state),
      enabled: this.options.config.enabled,
      repository: this.options.route.repository,
      neverSucceeded: this.state.lastSuccessAt === null,
    }
  }
  private save() {
    try {
      this.options.store.put('github-issue-watch', this.key, this.state)
      this.durable = structuredClone(this.state)
    } catch (cause) {
      this.state = structuredClone(this.durable)
      this.state.halted = true
      throw new LylflowError(
        'GITHUB_PERSISTENCE',
        'Issue checkpoint could not be persisted; scanning stopped. Repair storage and restart the plugin.',
        { cause },
      )
    }
  }
  start(): void {
    if (this.started || this.closed || !this.options.config.enabled) return
    this.started = true
    this.schedule()
  }
  wake(): void {
    if (!this.started || this.closed || this.state.halted) return
    clearTimeout(this.timer)
    this.state.nextPollAt = 0
    this.timer = setTimeout(() => void this.runOnce(), 0)
    this.timer.unref()
  }
  private schedule(): void {
    if (!this.started || this.closed || this.state.halted) return
    clearTimeout(this.timer)
    this.timer = setTimeout(
      () => void this.runOnce(),
      Math.min(2147483647, Math.max(0, this.state.nextPollAt - this.now())),
    )
    this.timer.unref()
  }
  /** One bounded window; failures remain observable and never advance the watermark. */
  runOnce(): Promise<void> {
    if (this.closed || this.state.halted || !this.options.config.enabled)
      return Promise.resolve()
    if (this.inflight) return this.inflight
    this.inflight = this.sweep()
      .catch((error) => {
        if (this.closed) return
        this.state.failures++
        this.state.lastError = {
          code:
            error instanceof LylflowError ? error.code : 'LYLFLOW_GITHUB_SCAN',
          message:
            error instanceof LylflowError
              ? error.message
              : 'Issue scan failed; inspect Host logs and retry after repairing the reported failure',
        }
        this.state.halted =
          this.state.halted ||
          (error instanceof GitHubFailure &&
            [401, 403, 404].includes(error.status)) ||
          (error instanceof LylflowError &&
            error.code === 'LYLFLOW_GITHUB_IDENTITY')
        const delay = Math.min(
          this.options.config.maxBackoffMs,
          Math.max(60000, this.options.config.intervalMs) *
            2 **
              Math.min(this.state.failures - 1, this.options.config.retryLimit),
        )
        this.state.nextPollAt =
          error instanceof IssueRateLimit
            ? Math.max(this.now() + 1000, error.retryAt)
            : this.now() + delay
        this.options.report?.(error)
        try {
          this.save()
        } catch (persistenceError) {
          this.state.halted = true
          this.state.lastError = {
            code: 'LYLFLOW_GITHUB_PERSISTENCE',
            message:
              'Issue checkpoint could not be persisted; repair storage and restart the plugin',
          }
          this.options.report?.(persistenceError)
        }
      })
      .finally(() => {
        this.inflight = undefined
        this.schedule()
      })
    return this.inflight
  }
  private async request<T>(
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const signal = AbortSignal.any([
      this.controller.signal,
      AbortSignal.timeout(this.options.config.requestTimeoutMs),
    ])
    return fn(signal)
  }
  private async sweep(): Promise<void> {
    const { api, route, label, config, source } = this.options
    if (!this.validated) {
      const repository = await this.request((signal) =>
        api.get('/repos/' + route.repository, signal),
      )
      if (repository.status === 429)
        throw new IssueRateLimit(repository.retryAt)
      if (
        repository.status !== 200 ||
        String(
          z.object({ id: z.number().int() }).parse(repository.value).id,
        ) !== route.repoId
      )
        throw new LylflowError(
          'GITHUB_IDENTITY',
          'Repository name no longer matches the configured repository ID; verify the repository route and restart',
        )
      const response = await this.request((signal) =>
        api.get(
          '/repos/' + route.repository + '/labels/' + encodeURIComponent(label),
          signal,
        ),
      )
      if (response.status === 429) throw new IssueRateLimit(response.retryAt)
      if (response.status !== 200)
        throw new LylflowError(
          'GITHUB_RESPONSE',
          'Label validation returned no response',
        )
      this.validated = true
    }
    let count = 0
    for (
      let pageNumber = 0;
      pageNumber < config.maxPagesPerSweep;
      pageNumber++
    ) {
      this.controller.signal.throwIfAborted()
      if (this.state.sweep?.phase === 'complete') {
        this.complete()
        return
      }
      const fullScan =
        !this.state.watermark ||
        !this.state.lastFullScanAt ||
        this.now() - Date.parse(this.state.lastFullScanAt) >=
          config.rescanIntervalMs
      const query =
        this.state.sweep?.query ??
        this.pages.query(
          route.repository,
          label,
          fullScan
            ? undefined
            : new Date(
                Date.parse(this.state.watermark!) - config.overlapMs,
              ).toISOString(),
        )
      const url = this.state.sweep?.next ?? query
      const page = await this.request((signal) => this.pages.get(url, signal))
      if (page.kind === 'rate-limited') throw new IssueRateLimit(page.retryAt)
      if (!this.state.sweep) {
        this.state.sweep = {
          phase: 'fetching',
          query,
          next: url,
          startedAt: page.serverDate,
          fullScan,
        }
        this.save()
      }
      if (count + page.items.length > config.maxIssuesPerSweep) break
      for (const raw of page.items) {
        this.controller.signal.throwIfAborted()
        if (typeof raw === 'object' && raw !== null && 'pull_request' in raw)
          continue
        const candidate = Issue.parse(raw)
        if (candidate.pull_request !== undefined) continue
        const input = await this.request((signal) =>
          eligibleIssue(api, route, String(candidate.number), label, signal),
        )
        if (!input) continue
        const result = await source.submit(input, this.controller.signal)
        if (result.kind === 'unmapped')
          throw new LylflowError(
            'GITHUB_UNMAPPED',
            'Issue source route is unavailable; restore the configured source project',
          )
        this.options.wake?.()
      }
      this.controller.signal.throwIfAborted()
      count += page.items.length
      this.state.sweep.next = page.next
      this.state.sweep.phase = page.next ? 'fetching' : 'complete'
      this.save()
      this.pages.commit(url, page)
      if (!page.next) {
        this.complete()
        return
      }
      if (page.next === url)
        throw new LylflowError(
          'GITHUB_LINK',
          'GitHub pagination repeated the current URL',
        )
      if (count >= config.maxIssuesPerSweep) break
    }
    this.state.nextPollAt = this.now() + config.intervalMs
    this.save()
  }
  private complete(): void {
    const sweep = this.state.sweep!
    this.state.watermark = sweep.startedAt
    this.state.lastSuccessAt = new Date(this.now()).toISOString()
    if (sweep.fullScan)
      this.state.lastFullScanAt = new Date(this.now()).toISOString()
    this.state.sweep = null
    this.state.failures = 0
    this.state.lastError = null
    this.state.nextPollAt = this.now() + this.options.config.intervalMs
    this.save()
  }
  async close(): Promise<void> {
    if (this.closed) {
      await this.inflight
      return
    }
    this.closed = true
    clearTimeout(this.timer)
    this.controller.abort()
    await this.inflight
  }
}
