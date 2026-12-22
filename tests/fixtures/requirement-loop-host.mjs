import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Presets from '@deepseek-ai/dsh-agent-preset-registry'
import Subagents, { STRUCTURED_OUTPUT_TOOL } from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import Local from '@deepseek-ai/dsh-subprocess-local'
import Worktrees from '../../lib/worktree-provider.js'
import Commands from '@deepseek-ai/dsh-commands'
import Storage from '@deepseek-ai/dsh-storage'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { apply as applyLylflow } from '../../lib/index.js'
import { ConfigSchema } from '../../lib/config.js'
import { EvaluationStore } from '../../lib/evaluation/store.js'
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { judgeResponse, judgeInput } from './evaluation-response.mjs'

/** Mount production AgentLoop, activations and JSONL persistence with a deterministic external model. */
export async function createLoopHost(root, respond, onCreated) {
  const ctx = new Context()
  const requests = []
  class Model extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model }
    }
    async *stream(options) {
      requests.push(options)
      const output = await respond(options)
      const id = 'fixture-' + randomUUID()
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id,
          name: output.__tool ?? STRUCTURED_OUTPUT_TOOL,
          arguments: JSON.stringify(
            output.__tool ? (output.args ?? {}) : output,
          ),
        },
      }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
  }
  try {
    await ctx.plugin(Loader)
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(Persistence, { root: join(root, 'sessions') })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Presets, { default: 'fixture' })
    ctx.provide('agentDefaultModel', {
      currentSelection() {
        return { provider: 'fixture', model: 'fixture' }
      },
    })
    await ctx.agentPresets.register({ id: 'fixture', plugins: [] })
    await ctx.plugin(SandboxPolicy)
    await ctx.plugin(Sandbox)
    await ctx.plugin(Local)
    await ctx.plugin(Worktrees, { retainOnArchive: true })
    await ctx.plugin(Subagents)
    await ctx.plugin(Spawn, { providerName: 'spawn' })
    await ctx.plugin(Commands)
    await ctx.plugin(Storage)
    ctx.effect(() => ctx.llm.registerAdapter(['fixture'], new Model()))
    ctx.on('agent/created', ({ agent }) => {
      onCreated?.(agent)
    })
    return { ctx, requests }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

async function runFixture(configPath) {
  const settings = JSON.parse(await readFile(configPath, 'utf8'))
  const root = settings.dataRoot
  const prPath = join(root, 'fixture-pr.json')
  let pr
  try {
    pr = JSON.parse(await readFile(prPath, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const routes = new Map()
  function git(path, ...args) {
    return execFileSync('git', args, { cwd: path, encoding: 'utf8' }).trim()
  }
  const remoteCalls = { api: 0, git: 0 }
  const upstream = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      if (url.pathname.startsWith('/repos/')) remoteCalls.api++
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString())
        : undefined
      function json(value, status = 200) {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(value))
      }
      if (url.pathname === '/embedding') {
        if (
          String(body.input).includes('Published A') &&
          !settings.embeddingFailed
        ) {
          settings.embeddingFailed = true
          await writeFile(configPath, JSON.stringify(settings))
          json({ error: 'temporary fixture outage' }, 503)
        } else json({ data: [{ embedding: [1, 0] }] })
      } else if (url.pathname === '/repos/o/r') {
        json({ id: 44, full_name: 'o/r' })
      } else if (url.pathname === '/repos/o/r/labels/dsh%3Aimplement') {
        json({ name: 'dsh:implement' })
      } else if (url.pathname === '/repos/o/r/issues/1') {
        json({
          number: 1,
          state: 'open',
          title: 'Requirement A',
          body: 'Implement the A feature',
          updated_at: 'v1',
          html_url: 'https://github.com/o/r/issues/1',
          labels: [{ name: 'dsh:implement' }],
        })
      } else if (url.pathname.endsWith('/pulls') && req.method === 'POST') {
        const sha = git(
          settings.repositories[0].localPath,
          '--git-dir=' + settings.repositories[0].gitRemote,
          'rev-parse',
          'refs/heads/' + body.head,
        )
        pr = {
          number: 1,
          state: 'open',
          changed_files: 1,
          head: { ref: body.head, sha, repo: { id: 44 } },
          base: { ref: 'main', repo: { id: 44 } },
        }
        await writeFile(prPath, JSON.stringify(pr))
        req.socket.destroy()
      } else if (url.pathname.endsWith('/pulls')) json(pr ? [pr] : [])
      else if (url.pathname.endsWith('/pulls/1')) json(pr)
      else if (url.pathname.endsWith('/pulls/1/files'))
        json([
          {
            filename: 'feature.mjs',
            status: 'added',
            patch: '+export const value = "A"',
          },
        ])
      else if (url.pathname.includes('/contents/feature.mjs')) {
        const content =
          git(
            settings.repositories[0].localPath,
            'show',
            pr.merge_commit_sha + ':feature.mjs',
          ) + '\n'
        json({
          type: 'file',
          path: 'feature.mjs',
          encoding: 'base64',
          size: Buffer.byteLength(content),
          content: Buffer.from(content).toString('base64'),
        })
      } else json({ error: 'Unknown fixture API ' + url.pathname }, 404)
    } catch (error) {
      res.writeHead(500)
      res.end(JSON.stringify({ error: error.message }))
    }
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamUrl = 'http://127.0.0.1:' + upstream.address().port
  const { ctx, requests } = await createLoopHost(root, async (options) => {
    const assessment = judgeResponse(options)
    if (assessment) return assessment
    const text = JSON.stringify(options.messages)
    if (text.includes('Compile a Wiki page'))
      return {
        summary: text.includes('feature.mjs')
          ? 'Published A. The committed feature exports value A.'
          : 'Repository documentation and coding conventions.',
      }
    if (text.includes('Implement the following plan')) {
      if (!text.includes('Fixture edits completed'))
        return { __tool: 'fixture_edit' }
      return { summary: 'Feature edited' }
    }
    if (text.includes('Requirement B') || text.includes('Requirement C'))
      return {
        kind: 'clarification',
        scope: 'B/C',
        subtasks: [],
        acceptance: [],
        questions: ['Fixture stops after planning'],
      }
    return {
      kind: 'planned',
      scope: 'A',
      subtasks: ['Implement feature'],
      acceptance: ['Compile and unit tests pass'],
      questions: [],
    }
  })
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'fixture_edit',
        description: 'Write the fixture feature in the assigned checkout',
        parameters: {},
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(_args, exec) {
          const cwd = exec.agent.ctx
            .get('workingDirectory')
            .get(exec.agent.session)
          await writeFile(
            join(cwd, 'feature.mjs'),
            'export const value = "A"\n',
          )
          return 'Fixture edits completed'
        },
      }),
    ),
  )
  ctx.provide('webServer', {
    host: '127.0.0.1',
    register(route) {
      if (routes.has(route.path)) throw Error('Duplicate route')
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  ctx.provide('credentials', {
    async resolve() {
      return { value: 'fixture' }
    },
  })
  settings.github.apiUrl = upstreamUrl
  settings.embedding.url = upstreamUrl + '/embedding'
  const config = ConfigSchema.parse(settings)
  if (config.github.triggerMode === 'webhook') {
    const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
    ctx.subprocess.spawn = (spec) => {
      if (spec.argv.some((arg) => ['fetch', 'ls-remote', 'push'].includes(arg)))
        remoteCalls.git++
      return spawn(spec)
    }
  }
  await applyLylflow(ctx, config)
  const store = ctx.storage.form('lylflow')
  let observe
  const pendingIds = store.pendingIds.bind(store)
  store.pendingIds = (...args) => {
    const result = pendingIds(...args)
    observe?.()
    return result
  }
  const save = store.save.bind(store)
  store.save = (...args) => {
    save(...args)
    process.send?.({ type: 'task', task: store.task(args[0].id) })
  }
  const put = store.put.bind(store)
  store.put = (...args) => {
    put(...args)
    if (args[0] === 'wiki-index' && args[2].error)
      process.send?.({ type: 'index-failed' })
  }
  const ownerId = SessionId('operator')
  const owner = (await ctx.sessionPersistence.stat(ownerId))
    ? await ctx.agents.resume({ resumeSessionId: ownerId })
    : await ctx.agents.create({
        sessionId: ownerId,
        meta: {
          cwd: settings.repositories[0].localPath,
          agentPreset: 'fixture',
        },
      })
  const server = createServer((req, res) => {
    const route = [...routes.values()].find(
      (route) =>
        req.url.split('?')[0] === route.path ||
        (route.kind === 'prefix' && req.url.startsWith(route.path + '/')),
    )
    if (route) void route.handler(req, res)
    else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const source = ctx.get('lylflow').registerSource('second', async () => {
    throw Error('Unused refresh')
  })
  process.on('message', async (message) => {
    try {
      let value
      if (message.kind === 'command')
        value = await ctx.commands.execute(
          owner.agent,
          message.line,
          [],
          new AbortController().signal,
        )
      else if (message.kind === 'idle-traffic') {
        const start = { ...remoteCalls }
        const until =
          Date.now() +
          Math.max(
            config.github.issueWatch.intervalMs,
            config.github.issueWatch.rescanIntervalMs,
            config.wikiDisclosure.snapshotPollMs,
            config.limits.pollMs,
          ) *
            2
        await new Promise((resolve) => {
          observe = () => {
            if (Date.now() < until) return
            observe = undefined
            setImmediate(resolve)
          }
        })
        value = {
          start,
          api: remoteCalls.api - start.api,
          git: remoteCalls.git - start.git,
        }
      } else if (message.kind === 'status') value = store.task(message.taskId)
      else if (message.kind === 'merge') {
        git(
          settings.repositories[0].localPath,
          '--git-dir=' + settings.repositories[0].gitRemote,
          'update-ref',
          'refs/heads/main',
          pr.head.sha,
        )
        pr = {
          ...pr,
          state: 'closed',
          merged: true,
          merge_commit_sha: pr.head.sha,
        }
        await writeFile(prPath, JSON.stringify(pr))
        value = pr
      } else if (message.kind === 'submit')
        value = await source.submit(message.input)
      else if (message.kind === 'inspect') {
        const task = store.task(message.taskId)
        const sessions = []
        for (const row of store.page(
          'task-sessions',
          '',
          128,
          store.maxRecordBytes * 128,
        )) {
          if (row.value.taskId !== task.id) continue
          const handle = await ctx.sessionPersistence.open(
            SessionId(row.id),
            'read',
          )
          try {
            sessions.push(JSON.stringify(await handle.read()))
          } finally {
            await handle.close()
          }
        }
        value = {
          task,
          judgedTaskIds: requests
            .map(judgeInput)
            .filter(Boolean)
            .filter(
              (input, index, all) =>
                all.findIndex((item) => item.runId === input.runId) === index,
            )
            .map((input) => input.candidate.taskId),
          evaluationReports: store
            .page(
              'evaluation-reports:' + task.target.repoId,
              '',
              128,
              store.maxRecordBytes * 128,
            )
            .map((row) =>
              new EvaluationStore(store, config.evaluation).report(
                task.target.repoId,
                row.id,
              ),
            )
            .filter((report) => report?.taskId === task.id),
          sessions,
          requests: JSON.stringify(requests),
          pages: store.page(
            'pages:' + task.target.repoId,
            '',
            32,
            store.maxRecordBytes * 32,
          ),
          vectors: store.page(
            'vectors:' + task.target.repoId,
            '',
            32,
            store.maxRecordBytes * 32,
          ),
        }
      } else if (message.kind === 'stop') {
        await source.close()
        await owner.dispose()
        await ctx.fiber.dispose()
        server.closeAllConnections()
        upstream.closeAllConnections()
        await Promise.all([
          new Promise((resolve) => server.close(resolve)),
          new Promise((resolve) => upstream.close(resolve)),
        ])
        process.send?.({ reply: message.id, value: true })
        process.disconnect()
        return
      }
      process.send?.({ reply: message.id, value })
    } catch (error) {
      process.send?.({ reply: message.id, error: error.stack })
    }
  })
  process.send?.({
    type: 'ready',
    url: 'http://127.0.0.1:' + server.address().port,
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runFixture(process.argv[2]).catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
