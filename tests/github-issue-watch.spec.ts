import { afterEach, expect, test, vi } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { GitHubApi } from '../src/github/api.ts'
import { IssueWatch } from '../src/github/issue-watch.ts'
import { createIntake } from '../src/intake.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const route = {
  sourceId: 'github',
  projectId: '44',
  repoId: '44',
  repository: 'o/r',
  branch: 'main',
}
test('reopens the SQLite checkpoint after process storage is closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-issue-restart-'))
  let store = new SqliteStore(join(root, 'state.sqlite'))
  let watch: IssueWatch | undefined
  try {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(response({ id: 44 }))
        .mockResolvedValueOnce(response({ name: 'dsh:implement' }))
        .mockResolvedValueOnce(
          response([issue(1)], {
            link: '<https://api.github.com/repos/o/r/issues?page=2>; rel="next"',
          }),
        )
        .mockResolvedValueOnce(response(issue(1)))
        .mockResolvedValueOnce(response({ id: 44 }))
        .mockResolvedValueOnce(response({ name: 'dsh:implement' }))
        .mockResolvedValueOnce(response([issue(1), issue(2)]))
        .mockResolvedValueOnce(response(issue(1)))
        .mockResolvedValueOnce(response(issue(2))),
    )
    watch = setup(store).watch
    await watch.runOnce()
    await watch.close()
    store.close()
    store = new SqliteStore(join(root, 'state.sqlite'))
    watch = setup(store).watch
    expect(watch.status().watermark).toBeNull()
    await watch.runOnce()
    expect(store.count('tasks')).toBe(2)
    expect(watch.status()).toMatchObject({
      sweep: null,
      watermark: '2026-12-04T12:00:00.000Z',
    })
  } finally {
    await watch?.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
const options = {
  enabled: true,
  intervalMs: 60000,
  overlapMs: 120000,
  rescanIntervalMs: 3600000,
  maxPagesPerSweep: 1,
  maxIssuesPerSweep: 100,
  requestTimeoutMs: 1000,
  retryLimit: 0,
  maxBackoffMs: 900000,
}
const issue = (n: number, extra = {}) => ({
  number: n,
  state: 'open',
  title: 'Issue ' + n,
  body: 'body',
  updated_at: '2026-12-04T12:00:00Z',
  html_url: 'https://github.com/o/r/issues/' + n,
  labels: [{ name: 'dsh:implement' }],
  ...extra,
})
const response = (value: unknown, headers = {}) =>
  new Response(JSON.stringify(value), {
    headers: { date: 'Fri, 04 Dec 2026 12:00:00 GMT', ...headers },
  })
afterEach(() => vi.unstubAllGlobals())
function setup(store = new SqliteStore(':memory:')) {
  const intake = createIntake(store, [route], {
    maxRequests: 10,
    maxInputBytes: 100000,
    maxRecordBytes: 10000,
  })
  const source = intake.register('github', async () => {
    throw Error('unused')
  })
  const api = new GitHubApi(
    'https://api.github.com',
    async () => 'secret',
    10000,
  )
  const watch = new IssueWatch({
    api,
    store,
    route,
    label: 'dsh:implement',
    source,
    config: options,
    now: () => Date.parse('2026-12-04T12:01:00Z'),
  })
  return { watch, store, source, api }
}
test('halts if checkpoint persistence fails and exposes the last durable watermark', async () => {
  const { watch, store } = setup()
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(response({ id: 44 }))
      .mockResolvedValueOnce(response({ name: 'dsh:implement' }))
      .mockResolvedValueOnce(response([])),
  )
  vi.spyOn(store, 'put').mockImplementation(() => {
    throw Error('disk full')
  })
  await watch.runOnce()
  expect(watch.status()).toMatchObject({
    halted: true,
    watermark: null,
    lastSuccessAt: null,
  })
  const fetcher = vi.mocked(fetch)
  const calls = fetcher.mock.calls.length
  await watch.runOnce()
  expect(fetcher).toHaveBeenCalledTimes(calls)
  await watch.close()
  store.close()
})
test('rejects a repository name reassigned to another repository ID', async () => {
  const { watch, store } = setup()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response({ id: 999 })))
  await watch.runOnce()
  expect(watch.status()).toMatchObject({
    halted: true,
    watermark: null,
    lastError: { code: 'LYLFLOW_GITHUB_IDENTITY' },
  })
  expect(store.count('tasks')).toBe(0)
  await watch.close()
  store.close()
})
test('continues a durable page after restart and excludes PRs and currently closed Issues', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(response({ id: 44 }))
      .mockResolvedValueOnce(response({ name: 'dsh:implement' }))
      .mockResolvedValueOnce(
        response([issue(1), issue(2, { pull_request: {} }), issue(3)], {
          link: '<https://api.github.com/repos/o/r/issues?page=2>; rel="next"',
        }),
      )
      .mockResolvedValueOnce(response(issue(1)))
      .mockResolvedValueOnce(response(issue(3, { state: 'closed' })))
      .mockResolvedValueOnce(response({ id: 44 }))
      .mockResolvedValueOnce(response({ name: 'dsh:implement' }))
      .mockResolvedValueOnce(response([issue(4)]))
      .mockResolvedValueOnce(response(issue(4))),
  )
  const { watch, store, source, api } = setup()
  await watch.runOnce()
  expect(store.count('tasks')).toBe(1)
  expect(watch.status()).toMatchObject({
    watermark: null,
    sweep: { next: 'https://api.github.com/repos/o/r/issues?page=2' },
  })
  await watch.close()
  const resumed = new IssueWatch({
    api,
    store,
    source,
    route,
    label: 'dsh:implement',
    config: options,
  })
  await resumed.runOnce()
  expect(store.count('tasks')).toBe(2)
  expect(resumed.status()).toMatchObject({
    watermark: '2026-12-04T12:00:00.000Z',
    sweep: null,
    failures: 0,
  })
  await resumed.close()
  await source.close()
  store.close()
})
test('does not commit a page when intake rejects and replays it safely', async () => {
  const { watch, store } = setup()
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(response({ id: 44 }))
      .mockResolvedValueOnce(response({ name: 'dsh:implement' }))
      .mockResolvedValueOnce(response([issue(1)]))
      .mockResolvedValueOnce(response(issue(1)))
      .mockResolvedValueOnce(response([issue(1)]))
      .mockResolvedValueOnce(response(issue(1))),
  )
  const original = store.put.bind(store)
  const put = vi.spyOn(store, 'put')
  put.mockImplementation((collection, id, value) => {
    if (collection === 'tasks') throw Error('disk full')
    original(collection, id, value)
  })
  await watch.runOnce()
  expect(watch.status().lastSuccessAt).toBeNull()
  expect(watch.status().lastError).toBeTruthy()
  put.mockRestore()
  await watch.runOnce()
  expect(store.count('tasks')).toBe(1)
  expect(watch.status().watermark).toBe('2026-12-04T12:00:00.000Z')
  await watch.close()
  store.close()
})
test('rate limits preserve cursor and fatal repository failures halt further reads', async () => {
  const { watch, store } = setup()
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(response({ id: 44 }))
    .mockResolvedValueOnce(response({ name: 'dsh:implement' }))
    .mockResolvedValueOnce(
      new Response('{}', {
        status: 429,
        headers: {
          date: 'Fri, 04 Dec 2026 12:00:00 GMT',
          'retry-after': '120',
        },
      }),
    )
    .mockResolvedValueOnce(new Response('{}', { status: 401 }))
  vi.stubGlobal('fetch', fetcher)
  await watch.runOnce()
  expect(watch.status()).toMatchObject({
    watermark: null,
    nextPollAt: Date.parse('2026-12-04T12:02:00Z'),
    failures: 1,
  })
  await watch.runOnce()
  await watch.runOnce()
  expect(watch.status().halted).toBe(true)
  expect(fetcher).toHaveBeenCalledTimes(4)
  await watch.close()
  store.close()
})
test('close aborts the HTTP read and awaits the scan before its owner closes storage', async () => {
  const { watch, store } = setup()
  let began!: () => void
  const started = new Promise<void>((resolve) => {
    began = resolve
  })
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (_url, init) => {
      began()
      return new Promise((_resolve, reject) =>
        init.signal.addEventListener(
          'abort',
          () => reject(init.signal.reason),
          { once: true },
        ),
      )
    }),
  )
  const run = watch.runOnce()
  await started
  await watch.close()
  await run
  expect(watch.status().watermark).toBeNull()
  expect(store.count('tasks')).toBe(0)
  store.close()
})
test('a scan exceeding twenty pages continues next window without advancing its watermark early', async () => {
  const { watch, store } = setup()
  const fetcher = vi.fn().mockImplementation(async (url: string) => {
    const parsed = new URL(url)
    if (parsed.pathname === '/repos/o/r') return response({ id: 44 })
    if (parsed.pathname.includes('/labels/'))
      return response({ name: 'dsh:implement' })
    const number = Number(parsed.pathname.split('/').at(-1))
    if (Number.isFinite(number)) return response(issue(number))
    const page = Number(parsed.searchParams.get('page') ?? 1)
    return response(
      [issue(page)],
      page < 21
        ? {
            link: `<https://api.github.com/repos/o/r/issues?page=${page + 1}>; rel="next"`,
          }
        : {},
    )
  })
  vi.stubGlobal('fetch', fetcher)
  for (let n = 0; n < 20; n++) await watch.runOnce()
  expect(store.count('tasks')).toBe(20)
  expect(watch.status().watermark).toBeNull()
  await watch.runOnce()
  expect(store.count('tasks')).toBe(21)
  expect(watch.status()).toMatchObject({
    sweep: null,
    watermark: '2026-12-04T12:00:00.000Z',
  })
  await watch.close()
  store.close()
})
test('uses GitHub time, overlap windows and periodic full rescans', async () => {
  const { store, source, api } = setup()
  let now = Date.parse('2026-12-04T13:00:00Z')
  const watch = new IssueWatch({
    api,
    store,
    source,
    route,
    label: 'dsh:implement',
    config: options,
    now: () => now,
  })
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (url: string) => {
      if (new URL(url).pathname === '/repos/o/r') return response({ id: 44 })
      if (url.includes('/labels/')) return response({ name: 'dsh:implement' })
      urls.push(url)
      return response([])
    }),
  )
  await watch.runOnce()
  expect(watch.status().watermark).toBe('2026-12-04T12:00:00.000Z')
  // Host is an hour ahead: a completed full scan must not run again immediately.
  await watch.runOnce()
  expect(new URL(urls[1]!).searchParams.get('since')).toBe(
    '2026-12-04T11:58:00.000Z',
  )
  now += 3600001
  await watch.runOnce()
  expect(new URL(urls[2]!).searchParams.has('since')).toBe(false)
  await watch.close()
  store.close()
})
