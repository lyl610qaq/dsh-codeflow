/** GitHub requests validate identity in their owning source or delivery adapter. */
import { boundedJson } from '../wiki/embedding.ts'
import { LylflowError } from '../error.ts'
export class GitHubApi {
  constructor(
    readonly base: string,
    readonly token: () => Promise<string>,
    readonly maxBytes: number,
  ) {}
  /** Resolve API URLs before credentials are obtained. Redirects are never followed. */
  url(path: string): string {
    const base = new URL(this.base)
    const url = new URL(
      path.startsWith('/') && !path.startsWith('//')
        ? this.base.replace(/\/$/, '') + path
        : path,
      this.base.replace(/\/$/, '') + '/',
    )
    if (url.origin !== base.origin || url.username || url.password || url.hash)
      throw new LylflowError(
        'GITHUB_PATH',
        'GitHub pagination must use the configured API origin',
      )
    return url.href
  }
  /** Return bounded JSON and response metadata; 304 has no JSON body. */
  async get(
    path: string,
    signal: AbortSignal,
    etag?: string,
  ): Promise<GitHubResponse> {
    const url = this.url(path)
    const token = await untilAborted(this.token(), signal)
    let response: Response
    try {
      response = await fetch(url, {
        signal,
        redirect: 'manual',
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(etag ? { 'If-None-Match': etag } : {}),
        },
      })
    } catch (cause) {
      signal.throwIfAborted()
      throw new LylflowError(
        'GITHUB_NETWORK',
        'GitHub request failed; check connectivity and retry',
        { cause },
      )
    }
    const headers = response.headers
    if (response.status === 304) return { status: 304, headers }
    if (
      response.status === 429 ||
      (response.status === 403 &&
        (headers.get('x-ratelimit-remaining') === '0' ||
          headers.has('retry-after')))
    ) {
      await response.body?.cancel()
      const now = Date.parse(headers.get('date') ?? '') || Date.now()
      const retry = headers.get('retry-after')
      const seconds =
        retry && /^\d+$/.test(retry)
          ? Number(retry) * 1000 + now
          : Date.parse(retry ?? '')
      const reset = Number(headers.get('x-ratelimit-reset')) * 1000
      return {
        status: 429,
        headers,
        retryAt: Math.max(
          now + 60000,
          Number.isFinite(seconds) ? seconds : 0,
          Number.isFinite(reset) ? reset : 0,
        ),
      }
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new GitHubFailure(response.status)
    }
    const reader = response.body?.getReader()
    const chunks: Uint8Array[] = []
    let bytes = 0
    try {
      if (reader)
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          bytes += chunk.value.byteLength
          if (bytes > this.maxBytes)
            throw new LylflowError(
              'GITHUB_LIMIT',
              'GitHub response exceeds configured byte budget',
            )
          chunks.push(chunk.value)
        }
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      return { status: 200, headers, value }
    } catch (cause) {
      if (reader) await reader.cancel().catch(() => undefined)
      signal.throwIfAborted()
      if (cause instanceof LylflowError) throw cause
      throw new LylflowError(
        'GITHUB_RESPONSE',
        'GitHub returned an unreadable JSON response',
        { cause },
      )
    } finally {
      reader?.releaseLock()
    }
  }
  async request(
    path: string,
    signal: AbortSignal,
    method = 'GET',
    body?: unknown,
  ): Promise<unknown> {
    if (!path.startsWith('/') || path.startsWith('//'))
      throw new LylflowError('GITHUB_PATH', 'Invalid GitHub API path')
    if (method === 'GET') {
      const result = await this.get(path, signal)
      if (result.status === 429) throw new GitHubRateLimit(result.retryAt)
      if (result.status !== 200)
        throw new LylflowError(
          'GITHUB_RESPONSE',
          'Expected a GitHub response body',
        )
      return result.value
    }
    const response = await fetch(this.base.replace(/\/$/, '') + path, {
      method,
      signal,
      redirect: 'manual',
      headers: {
        Authorization: 'Bearer ' + (await untilAborted(this.token(), signal)),
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return boundedJson(response, this.maxBytes)
  }
}
/** GitHub's earliest permitted retry time, in epoch milliseconds. */
export class GitHubRateLimit extends LylflowError {
  constructor(readonly retryAt: number) {
    super('GITHUB_RATE_LIMIT', 'GitHub rate limit reached; waiting for reset')
  }
}
/** HTTP failures retain status for retry and configuration recovery decisions. */
export class GitHubFailure extends LylflowError {
  constructor(readonly status: number) {
    super(
      'GITHUB_HTTP',
      `GitHub returned HTTP ${status}; verify repository, label and credential permissions before retrying`,
    )
  }
}
export type GitHubResponse =
  | { status: 200; headers: Headers; value: unknown }
  | { status: 304; headers: Headers }
  | { status: 429; headers: Headers; retryAt: number }
async function untilAborted<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([operation, cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
