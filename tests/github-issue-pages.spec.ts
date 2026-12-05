import { afterEach, expect, test, vi } from 'vitest'
import { GitHubApi } from '../src/github/api.ts'
import { IssuePages } from '../src/github/issue-pages.ts'
const api = () =>
  new GitHubApi('https://api.github.com', async () => 'secret', 4096)
afterEach(() => vi.unstubAllGlobals())
test('preserves pagination metadata and reuses only committed URL cache on 304', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      new Response('[{"number":1}]', {
        headers: {
          date: 'Fri, 04 Dec 2026 12:00:00 GMT',
          etag: '"v1"',
          link: '<https://api.github.com/repos/o/r/issues?page=2>; rel="next"',
        },
      }),
    )
    .mockResolvedValueOnce(
      new Response(null, {
        status: 304,
        headers: { date: 'Fri, 04 Dec 2026 12:01:00 GMT' },
      }),
    )
  vi.stubGlobal('fetch', fetcher)
  const pages = new IssuePages(api())
  const url = 'https://api.github.com/repos/o/r/issues?page=1'
  const first = await pages.get(url, new AbortController().signal)
  expect(first.kind).toBe('page')
  if (first.kind !== 'page') throw Error('page expected')
  pages.commit(url, first)
  const cached = await pages.get(url, new AbortController().signal)
  expect(cached).toMatchObject({
    kind: 'page',
    next: 'https://api.github.com/repos/o/r/issues?page=2',
    items: [{ number: 1 }],
  })
  expect(fetcher.mock.calls[1]?.[1].headers['If-None-Match']).toBe('"v1"')
})
test('rejects foreign links, redirects and malformed JSON without losing limit headers', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      new Response('[]', {
        headers: {
          date: 'Fri, 04 Dec 2026 12:00:00 GMT',
          link: '<https://evil.test/issues>; rel="next"',
        },
      }),
    )
    .mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.test/' },
      }),
    )
    .mockResolvedValueOnce(new Response('{'))
    .mockResolvedValueOnce(
      new Response('{}', {
        status: 429,
        headers: {
          'retry-after': '120',
          date: 'Fri, 04 Dec 2026 12:00:00 GMT',
        },
      }),
    )
  vi.stubGlobal('fetch', fetcher)
  const pages = new IssuePages(api())
  const url = 'https://api.github.com/repos/o/r/issues'
  for (let i = 0; i < 3; i++)
    await expect(pages.get(url, new AbortController().signal)).rejects.toThrow()
  expect(await pages.get(url, new AbortController().signal)).toEqual({
    kind: 'rate-limited',
    retryAt: Date.parse('2026-12-04T12:02:00Z'),
  })
  expect(
    fetcher.mock.calls.every((call) => call[1].redirect === 'manual'),
  ).toBe(true)
})
test('304 without a committed cache repeats the URL unconditionally', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(
      new Response('[]', {
        headers: { date: 'Fri, 04 Dec 2026 12:00:00 GMT' },
      }),
    )
  vi.stubGlobal('fetch', fetcher)
  expect(
    await new IssuePages(api()).get(
      'https://api.github.com/repos/o/r/issues',
      new AbortController().signal,
    ),
  ).toMatchObject({ kind: 'page', items: [] })
  expect(fetcher).toHaveBeenCalledTimes(2)
})
test('abort cancels credential waits before dispatch and API roots retain enterprise prefixes', async () => {
  const controller = new AbortController()
  const pending = new GitHubApi(
    'https://enterprise.test/api/v3',
    () => new Promise(() => {}),
    4096,
  )
  expect(pending.url('/repos/o/r')).toBe(
    'https://enterprise.test/api/v3/repos/o/r',
  )
  const operation = pending.get('/repos/o/r', controller.signal)
  const rejected = expect(operation).rejects.toThrow('stopping')
  controller.abort(Error('stopping'))
  await rejected
})
