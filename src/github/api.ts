/** GitHub requests validate identity in their owning source or delivery adapter. */
import { boundedJson } from '../wiki/embedding.ts'
import { LylflowError } from '../error.ts'
export class GitHubApi {
  constructor(
    readonly base: string,
    readonly token: () => Promise<string>,
    readonly maxBytes: number,
  ) {}
  async request(
    path: string,
    signal: AbortSignal,
    method = 'GET',
    body?: unknown,
  ): Promise<unknown> {
    if (!path.startsWith('/') || path.startsWith('//'))
      throw new LylflowError('GITHUB_PATH', 'Invalid GitHub API path')
    const response = await fetch(this.base.replace(/\/$/, '') + path, {
      method,
      signal,
      headers: {
        Authorization: 'Bearer ' + (await this.token()),
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return boundedJson(response, this.maxBytes)
  }
}
