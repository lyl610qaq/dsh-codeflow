// @vitest-environment jsdom
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { test, expect } from 'vitest'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import { SqliteStore } from '../src/sqlite-store.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { ProjectCatalog } from '../src/wiki/layout.ts'
import { createKbApi } from '../src/wiki/kb-api.ts'

test('the Distill view renders real Host Issue queue responses', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lylflow-queue-ui-'))
  const store = new SqliteStore(':memory:')
  const config = ConfigSchema.parse({
    ...example,
    dataRoot: directory,
    wikiRoot: join(directory, 'wiki'),
    wikiWeb: { access: 'local-owner', singleOwner: true },
  })
  const catalog = new ProjectCatalog(directory, config.wikiRoot, store)
  const wiki = new Wiki(
    config.wikiRoot,
    store,
    { maxBytes: 4096, pageSize: 4, exclusive: true },
    catalog,
  )
  const api = createKbApi({
    config,
    store,
    wiki,
    catalog,
    initialize: async () => 'import',
    wake() {},
  })
  const server = createServer((req, res) => {
    void api.route.handler(req, res, {} as never)
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  try {
    const target = config.repositories[0]!
    store.put('tasks', 'issue-2', {
      id: 'issue-2',
      target,
      input: {
        sourceProjectId: target.projectId,
        externalRequirementId: '2',
        revision: 'v1',
        deliveryKey: 'delivery',
        title: 'Issue 2 red button',
        body: 'Change the button',
        sourceUrl: 'https://github.com/o/r/issues/2',
      },
      state: 'awaiting_merge',
      revision: 0,
      attempts: 0,
      evidence: {},
      nextAt: 0,
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string')
      throw Error('Missing test server address')
    const response = await fetch(
      'http://127.0.0.1:' +
        address.port +
        '/dsh-kb/api/queue?kb=repo-' +
        target.repoId,
    )
    expect(response.status).toBe(200)
    const data = await response.json()
    expect(data.stats).toMatchObject({
      running: 1,
      done: 0,
      queued: 0,
      failed: 0,
      skipped: 0,
    })
    expect(data.items[0]).toMatchObject({
      status: 'running',
      note: 'awaiting_merge',
      retryable: false,
    })
    const require = createRequire(import.meta.url)
    const source = await readFile(
      join(
        dirname(require.resolve('@weibaohui/dsh-kb/package.json')),
        'client/index.js',
      ),
      'utf8',
    )
    const module = { exports: {} as Record<string, unknown> }
    runInNewContext(source + '\nmodule.exports.QueueView = QueueView', {
      React,
      module,
      require,
      document,
      window,
      console,
      setTimeout,
      clearTimeout,
      AbortController,
    })
    const QueueView = module.exports.QueueView as React.ComponentType<
      Record<string, unknown>
    >
    await act(async () => {
      root.render(
        React.createElement(QueueView, {
          data,
          kbs: [],
          onAction() {},
          onNav() {},
          onHint() {},
          onToggleDistill() {},
        }),
      )
    })
    expect(container.textContent).toContain('Issue 2 red button')
    expect(container.textContent).toContain('awaiting_merge')
    expect(container.querySelectorAll('.kb-q-acts button')).toHaveLength(0)
    const oldHost = {
      ...data,
      items: data.items.map((item: Record<string, unknown>) => {
        const older = { ...item }
        delete older.rel
        return older
      }),
    }
    await act(async () => {
      root.render(
        React.createElement(QueueView, {
          data: oldHost,
          kbs: [],
          onAction() {},
          onNav() {},
          onHint() {},
          onToggleDistill() {},
        }),
      )
    })
    expect(container.textContent).toContain('Issue 2 red button')
    expect(container.textContent).toContain('awaiting_merge')
    const completed = store.task('issue-2')!
    store.save({ ...completed, state: 'completed' })
    store.save({ ...completed, id: 'second-done', state: 'completed' })
    store.save({
      ...completed,
      id: 'z-foreign',
      target: { ...completed.target, repoId: '777' },
      state: 'completed',
    })
    config.limits.pageRows = 1
    const finished = await (
      await fetch(
        'http://127.0.0.1:' +
          address.port +
          '/dsh-kb/api/queue?kb=repo-' +
          target.repoId,
      )
    ).json()
    expect(finished.stats).toMatchObject({ done: 2, running: 0 })
    expect(finished.items).toHaveLength(1)
    expect(finished.items[0].retryable).toBe(false)
    await act(async () =>
      root.render(
        React.createElement(QueueView, {
          data: finished,
          kbs: [],
          onAction() {},
          onNav() {},
          onHint() {},
          onToggleDistill() {},
        }),
      ),
    )
    expect(container.querySelectorAll('.kb-q-acts button')).toHaveLength(0)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    if (previous === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT
    else globals.IS_REACT_ACT_ENVIRONMENT = previous
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await api.close()
    await wiki.close()
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})
