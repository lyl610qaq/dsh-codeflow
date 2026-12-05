import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { createServer } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHmac } from 'node:crypto'
import { expect, test } from 'vitest'
import { apply } from '../src/index.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
test('the mounted Host acknowledges signed HTTP intake after persistence and unmounts cleanly', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lylflow-profile-'))
  const ctx = new Context()
  let route: WebRoute | undefined
  ctx.provide('webServer', {
    host: '127.0.0.1',
    register(value: WebRoute) {
      route = value
      return () => {
        route = undefined
      }
    },
  } as never)
  ctx.provide('credentials', {
    async resolve() {
      return { value: 'secret' }
    },
  } as never)
  ctx.provide('agents', {
    get() {
      return undefined
    },
    async create() {
      throw Error('No model configured in fixture')
    },
  } as never)
  ctx.provide('commands', {} as never)
  ctx.provide('agentPresets', {
    async resolve() {
      return { id: 'standard' }
    },
  } as never)
  ctx.provide('subagents', {} as never)
  ctx.provide('worktrees', {} as never)
  ctx.provide('subprocess', {} as never)
  ctx.provide('logger', { warn() {}, error() {} } as never)
  await ctx.plugin(Storage)
  const config = ConfigSchema.parse({
    ...example,
    dataRoot: directory,
    wikiRoot: join(directory, 'wiki'),
    repositories: [
      { ...example.repositories[0], repoId: '44', projectId: '44' },
    ],
  })
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url?.endsWith('/issues/7')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          number: 7,
          state: 'open',
          title: 'Feature',
          body: 'Build it',
          updated_at: '2026-12-04T12:00:00Z',
          html_url: 'https://github.com/o/r/issues/7',
          labels: [{ name: 'dsh:implement' }],
        }),
      )
    } else if (route) void Promise.resolve(route.handler(req, res))
    else {
      res.writeHead(404)
      res.end()
    }
  })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string')
      throw Error('Missing test port')
    config.github.apiUrl = 'http://127.0.0.1:' + address.port
    await apply(ctx, config)
    const payload = JSON.stringify({
      action: 'labeled',
      repository: { id: 44, full_name: 'o/r' },
      label: { name: 'dsh:implement' },
      issue: {
        number: 7,
        state: 'open',
        title: 'Feature',
        body: 'Build it',
        updated_at: 'v1',
        html_url: 'https://github.com/o/r/issues/7',
      },
    })
    const headers = {
      'x-github-event': 'issues',
      'x-github-delivery': 'delivery-1',
      'x-hub-signature-256':
        'sha256=' +
        createHmac('sha256', 'secret').update(payload).digest('hex'),
    }
    const url = 'http://127.0.0.1:' + address.port + config.webhook.path
    expect(
      (await fetch(url, { method: 'POST', headers, body: payload })).status,
    ).toBe(202)
    const first = ctx.storage.form('lylflow').pendingIds(4)
    expect(first).toHaveLength(1)
    expect(
      (await fetch(url, { method: 'POST', headers, body: payload })).status,
    ).toBe(202)
    expect(ctx.storage.form('lylflow').pendingIds(4)).toEqual(first)
    await ctx.fiber.dispose()
    expect(route).toBeUndefined()
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})
