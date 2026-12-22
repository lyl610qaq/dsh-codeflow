// @vitest-environment jsdom
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { expect, test, vi } from 'vitest'

const json = (data: object) =>
  new Response(JSON.stringify({ ok: true, ...data }))
const dead = {
  id: '7',
  repoId: '44',
  state: 'dead',
  delivery: 'guid-7',
  event: 'issues',
  action: 'opened',
  number: 42,
  attempts: 3,
  replayCount: 1,
  errorCode: 'DENIED',
  receivedAt: 1000,
}
const page = {
  mode: 'webhook',
  status: {
    pending: 0,
    processing: 0,
    retryWait: 2,
    dead: 1,
    applied: 1,
    ignored: 0,
  },
  items: [
    dead,
    {
      ...dead,
      id: '6',
      delivery: 'guid-6',
      state: 'applied',
      taskId: 'task-9',
    },
  ],
  nextCursor: '6',
}

async function openPage(
  lang: 'ZH' | 'EN',
  request: (url: URL, init: RequestInit) => Promise<Response>,
) {
  const require = createRequire(import.meta.url)
  const source = await readFile(
    join(
      dirname(require.resolve('@weibaohui/dsh-kb/package.json')),
      'client/index.js',
    ),
    'utf8',
  )
  const module = { exports: {} as Record<string, React.ComponentType> }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  runInNewContext(
    source +
      '\nt = makeT(key => ' +
      lang +
      '[key]); module.exports.Page = KbPage;',
    {
      React,
      require,
      module,
      document,
      window,
      URL,
      console,
      Element,
      CustomEvent,
      AbortController,
      crypto,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      async fetch(input: string, init: RequestInit = {}) {
        const url = new URL(input, 'http://localhost')
        if (url.pathname.includes('/github/') || url.searchParams.has('taskId'))
          return request(url, init)
        if (url.pathname.endsWith('/kbs'))
          return json({
            kbs: [
              { id: 'repo-44', name: 'First' },
              { id: 'repo-45', name: 'Second' },
            ],
          })
        if (url.pathname.endsWith('/status'))
          return json({ root: '/fixture', pollMs: 1000, exclusiveWiki: true })
        if (url.pathname.endsWith('/doc'))
          return json({
            doc: { kind: 'md', body: '# Fixture', rel: 'index.md' },
          })
        return json({ entries: [], items: [], stats: {} })
      },
    },
  )
  const buttons = (text: string) =>
    [...container.querySelectorAll('button')].filter(
      (b) => b.textContent === text,
    )
  const click = async (text: string) => {
    expect(buttons(text), text).toHaveLength(1)
    await act(async () => buttons(text)[0]!.click())
  }
  const change = async (selector: string, value: string) => {
    const input = container.querySelector<HTMLInputElement>(selector)!
    await act(async () => {
      input.value = value
      Simulate.change(input)
    })
  }
  await act(async () => root.render(React.createElement(module.exports.Page!)))
  await click(lang === 'ZH' ? '📚知识库' : '📚Knowledge')
  return {
    container,
    click,
    buttons,
    change,
    async close() {
      await act(async () => root.unmount())
      container.remove()
      document.documentElement.removeAttribute('data-dsh-kb-active')
      vi.unstubAllGlobals()
      vi.useRealTimers()
    },
  }
}

test('project events page loads local pages on demand and drops late results on project switch', async () => {
  vi.useFakeTimers()
  const urls: string[] = []
  const late = Promise.withResolvers<Response>()
  let signal: AbortSignal | null | undefined
  const { container, click, buttons, change, close } = await openPage(
    'ZH',
    async (url, init) => {
      urls.push(url.pathname + url.search)
      if (url.searchParams.has('cursor')) {
        signal = init.signal
        return late.promise
      }
      if (url.searchParams.has('taskId'))
        return json({
          items: [
            {
              taskId: 'task-9',
              kbId: 'repo-44',
              name: 'Fix panel',
              note: 'blocked',
              error: 'WAIT',
            },
          ],
        })
      if (url.searchParams.get('kb') === 'repo-45')
        return json({
          ...page,
          mode: 'legacy',
          status: null,
          items: [],
          nextCursor: undefined,
        })
      return json(page)
    },
  )
  try {
    expect(urls).toHaveLength(0)
    await click('GitHub 事件')
    await act(async () => vi.advanceTimersByTimeAsync(4000))
    expect(urls).toEqual(['/dsh-kb/api/github/events?kb=repo-44'])
    expect(container.textContent).toContain('等待重试 2')
    expect(container.textContent).toContain('DENIED')
    expect(buttons('重放')).toHaveLength(1)
    await click('任务 task-9')
    expect(urls.at(-1)).toBe('/dsh-kb/api/queue?kb=repo-44&taskId=task-9')
    expect(container.textContent).toContain('blocked')
    expect(buttons('任务评测报告')).toHaveLength(1)
    await click('继续加载')
    expect(urls.at(-1)).toContain('?kb=repo-44&cursor=6')
    await change('.kb-side select', 'repo-45')
    expect(signal?.aborted).toBe(true)
    await click('GitHub 事件')
    await act(async () => late.resolve(json(page)))
    expect(container.textContent).toContain('旧版轮询')
    expect(container.textContent).not.toContain('guid-7')
    expect(buttons('定向核对')).toHaveLength(0)
  } finally {
    await close()
  }
})

test('replay binds the observed attempts and retries an uncertain POST with the same key', async () => {
  const posts: { url: string; body: Record<string, unknown> }[] = []
  const { container, click, buttons, change, close } = await openPage(
    'EN',
    async (url, init) => {
      if (init.method !== 'POST') return json(page)
      posts.push({
        url: url.pathname + url.search,
        body: JSON.parse(String(init.body)),
      })
      if (posts.length === 1) throw Error('offline')
      return json({})
    },
  )
  try {
    await click('GitHub events')
    await click('Replay')
    expect(buttons('Confirm replay')[0]!.disabled).toBe(true)
    expect(container.textContent).toContain('issues.opened #42')
    await change('form input[name=reason]', ' permissions fixed ')
    await click('Confirm replay')
    expect(container.textContent).toContain('offline')
    await click('Confirm replay')
    expect(posts[0]).toEqual({
      url: '/dsh-kb/api/github/events/replay?kb=repo-44',
      body: {
        id: '7',
        attempts: 3,
        reason: 'permissions fixed',
        key: expect.any(String),
      },
    })
    expect(posts[1]).toEqual(posts[0])
    await click('Reconcile')
    await change('form input[name=reason]', 'missed webhook')
    expect(buttons('Confirm reconciliation')[0]!.disabled).toBe(true)
    await change('form select', 'check_suite')
    await change('form input[name=number]', '81')
    await click('Confirm reconciliation')
    expect(posts[2]).toEqual({
      url: '/dsh-kb/api/github/reconcile?kb=repo-44',
      body: {
        event: 'check_suite',
        number: 81,
        reason: 'missed webhook',
        key: expect.any(String),
      },
    })
    expect(posts[2]!.body.key).not.toBe(posts[0]!.body.key)
    await click('Reconcile')
    await change('form select', 'push')
    await change('form input[name=reason]', 'refresh branch')
    await click('Confirm reconciliation')
    expect(posts[3]!.body).toEqual({
      event: 'push',
      reason: 'refresh branch',
      key: expect.any(String),
    })
  } finally {
    await close()
  }
})

test('filtering loaded deliveries is local and a failed page leaves existing results intact', async () => {
  let reads = 0
  const { container, click, buttons, change, close } = await openPage(
    'EN',
    async (url) => {
      reads++
      if (!url.searchParams.has('cursor')) return json(page)
      if (reads === 2)
        return new Response(JSON.stringify({ error: 'Sign in' }), {
          status: 401,
        })
      return json({
        ...page,
        items: [{ ...dead, id: '5', delivery: 'guid-5', state: 'retry_wait' }],
        nextCursor: undefined,
      })
    },
  )
  try {
    await click('GitHub events')
    await click('Load more')
    expect(container.textContent).toContain('Sign in')
    expect(container.textContent).toContain('guid-7')
    await click('Load more')
    expect(buttons('Load more')).toHaveLength(0)
    expect(container.textContent).not.toContain('Sign in')
    expect(container.textContent).toContain('guid-7')
    expect(container.textContent).toContain('guid-5')
    await change('.kb-gh select', 'retry_wait')
    expect(container.textContent).not.toContain('guid-7')
    expect(container.textContent).toContain('guid-5')
    expect(buttons('Replay')).toHaveLength(0)
    expect(reads).toBe(3)
  } finally {
    await close()
  }
})
