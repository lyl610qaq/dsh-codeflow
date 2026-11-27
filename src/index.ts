/** Cordis Host composition for durable requirement execution and Wiki maintenance. */
import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-storage'
import '@deepseek-ai/dsh-host-webserver'
import '@deepseek-ai/dsh-commands'
import '@deepseek-ai/dsh-credentials'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { resolve } from 'node:path'
import { ConfigSchema } from './config.ts'
import type { Config as PluginConfig } from './config.ts'
import { SqliteStore } from './sqlite-store.ts'
import { createIntake } from './intake.ts'
import { createRunner } from './runner.ts'
import { createStages } from './stages.ts'
import { GitHubApi } from './github/api.ts'
import {
  acceptMerge,
  githubIssueReader,
  IssueEvent,
  normalizeIssue,
} from './github/issue-source.ts'
import { verifyEvent, WebhookAdmission } from './github/webhook.ts'
import { Wiki } from './wiki/eli.ts'
import { eliService } from './wiki/eli-service.ts'
import { WikiIndex } from './wiki/vector-index.ts'
import { createEmbeddingProvider } from './wiki/embedding.ts'
import { startImport } from './wiki/init.ts'
import { LylflowError } from './error.ts'

export const name = 'lylflow'
export const inject = [
  'storage',
  'webServer',
  'commands',
  'credentials',
  'agents',
  'subagents',
  'subprocess',
  'worktrees',
  'sandbox',
  'sandboxPolicy',
  'tools',
]
declare module '@deepseek-ai/dsh-storage' {
  interface StorageForms {
    lylflow: SqliteStore
  }
}
export const Config = ConfigSchema
export async function apply(ctx: Context, input: PluginConfig) {
  const config = ConfigSchema.parse(input)
  const store = new SqliteStore(
    resolve(config.dataRoot, 'lylflow.sqlite'),
    config.limits.maxRecordBytes,
    config.limits.sqliteCacheKiB,
  )
  const cleanups: (() => void | Promise<void>)[] = [() => store.close()]
  ctx.effect(() => async () => {
    const errors: unknown[] = []
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length)
      throw new AggregateError(errors, 'Lylflow cleanup failed')
  })
  const wiki = new Wiki(config.wikiRoot, store, {
    maxBytes: config.limits.wikiBytes,
    pageSize: config.limits.pageRows,
    exclusive: config.exclusiveWiki,
  })
  cleanups.push(() => wiki.close())
  await wiki.recover()
  async function credential(ref: string) {
    const value = await ctx.credentials.resolve(credentialRef(ref))
    if (!value?.value)
      throw new LylflowError('CREDENTIAL', 'Configure credential ' + ref)
    return value.value
  }
  await Promise.all(
    [
      config.webhook.secretRef,
      config.github.credentialRef,
      config.embedding.credentialRef,
    ].map(credential),
  )
  const api = new GitHubApi(
    config.github.apiUrl,
    () => credential(config.github.credentialRef),
    config.github.maxBytes,
  )
  const embedder = createEmbeddingProvider(config.embedding, () =>
    credential(config.embedding.credentialRef),
  )
  const index = new WikiIndex(store, wiki, embedder, {
    maxRows: config.limits.pageRows,
    maxBytes: config.limits.pageBytes,
    dimensions: config.embedding.dimensions,
    topK: config.limits.topK,
  })
  const intake = createIntake(store, config.repositories, {
    maxRequests: config.webhook.maxRequests,
    maxInputBytes: config.webhook.maxBytes,
    maxRecordBytes: config.limits.maxRecordBytes,
  })
  const sourceIds = config.github.sourceIds
  const sources = new Map(
    sourceIds.map((id) => [
      id,
      intake.register(
        id,
        githubIssueReader(
          api,
          config.repositories.filter((repo) => repo.sourceId === id),
        ),
      ),
    ]),
  )
  const runner = createRunner(
    store,
    createStages(ctx, config, store, api, wiki, index, () =>
      credential(config.github.credentialRef),
    ),
    config.limits,
  )
  cleanups.push(() => runner.close())
  const admission = new WebhookAdmission(
    config.webhook.maxRequests,
    config.webhook.maxBytes,
    config.webhook.maxBody,
  )
  const commandDisposers = new Map<string, (() => void)[]>()
  function commands(agent: Agent) {
    if (
      !config.operatorSessionIds.includes(agent.id) ||
      commandDisposers.has(agent.id)
    )
      return
    const definitions = [
      {
        name: 'wiki-init',
        description: 'Initialize project Wiki from committed Markdown',
        handler: async (raw: string) => {
          const repo = config.repositories.find(
            (repo) => repo.repository === raw.trim(),
          )
          if (!repo)
            throw new LylflowError('PROJECT', 'Repository is not configured')
          const id = await startImport(store, repo.repoId, repo)
          runner.wake()
          return id
        },
      },
      {
        name: 'wiki-init-status',
        description: 'Read Wiki initialization status',
        handler: async (raw: string) =>
          JSON.stringify(runner.status(raw.trim())),
      },
      {
        name: 'lylflow-status',
        description: 'Read requirement task status',
        handler: async (raw: string) =>
          JSON.stringify(runner.status(raw.trim())),
      },
      {
        name: 'wiki-init-retry',
        description: 'Retry a blocked Wiki initialization',
        handler: async (raw: string) => {
          runner.retry(raw.trim())
          return 'Retry queued'
        },
      },
      {
        name: 'lylflow-retry',
        description: 'Retry a blocked requirement task',
        handler: async (raw: string) => {
          const task = store.task(raw.trim())
          if (task?.state === 'blocked' && task.resumeAt === 'planning') {
            const reader = intake.readers.get(task.target.sourceId)
            if (!reader)
              throw new LylflowError(
                'SOURCE_CLOSED',
                'Source reader is unavailable',
              )
            const revision = await reader(
              task.input.sourceProjectId,
              task.input.externalRequirementId,
            )
            store.save(
              { ...task, input: revision, revision: task.revision + 1 },
              task.revision,
            )
          }
          runner.retry(raw.trim())
          return 'Retry queued'
        },
      },
    ]
    const registered = definitions.map((definition) =>
      agent.ctx.commands.register({
        name: definition.name,
        description: definition.description,
        handler: async (invocation) => ({
          kind: 'success',
          text: await definition.handler(invocation.rawInput),
        }),
      }),
    )
    commandDisposers.set(agent.id, registered)
    agent.ctx.effect(() => () => {
      for (const dispose of registered) dispose()
      commandDisposers.delete(agent.id)
    })
  }
  const disposeStorage = ctx.storage.mount('lylflow', store)
  cleanups.push(disposeStorage)
  const disposeIntake = ctx.provide('lylflow', {
    registerSource: intake.register,
    status: runner.status,
    retry: runner.retry,
  })
  cleanups.push(() => disposeIntake())
  const disposeEli = ctx.provide(
    'eliKb',
    eliService(
      wiki,
      [...new Set(config.repositories.map((repo) => repo.repoId))],
      config.limits.contextFiles,
    ),
  )
  cleanups.push(() => disposeEli())
  const unlisten = ctx.on('agent/created', ({ agent }) => {
    commands(agent)
    return undefined
  })
  cleanups.push(() => {
    unlisten()
  })
  for (const id of config.operatorSessionIds) {
    const agent = ctx.agents.get(id as Agent['id'])
    if (agent) commands(agent)
  }
  let closing = false
  const requests = new Set<import('node:http').IncomingMessage>()
  const route = ctx.webServer.register({
    kind: 'exact',
    path: config.webhook.path,
    auth: 'anonymous',
    handler: async (req, res) => {
      requests.add(req)
      req.setTimeout(config.embedding.timeoutMs, () => req.destroy())
      let release: (() => void) | undefined
      try {
        if (req.method !== 'POST') {
          res.writeHead(405)
          res.end()
          return
        }
        release = admission.reserve()
        const delivery = req.headers['x-github-delivery']
        const eventName = req.headers['x-github-event']
        const signature = req.headers['x-hub-signature-256']
        if (
          typeof delivery !== 'string' ||
          typeof eventName !== 'string' ||
          typeof signature !== 'string'
        )
          throw new LylflowError(
            'SIGNATURE',
            'Missing GitHub signature headers',
          )
        const raw = verifyEvent(
          await admission.read(req),
          signature,
          await credential(config.webhook.secretRef),
          config.webhook.maxBody,
        )
        if (closing) throw new LylflowError('CLOSED', 'Plugin is stopping')
        if (!['issues', 'pull_request'].includes(eventName)) {
          res.writeHead(204)
          res.end()
          return
        }
        const event = IssueEvent.parse(raw)
        const repo = config.repositories.find(
          (repo) =>
            repo.repoId === String(event.repository.id) &&
            config.github.sourceIds.includes(repo.sourceId),
        )
        if (!repo) {
          res.writeHead(204)
          res.end()
          return
        }
        let accepted = false
        if (
          eventName === 'issues' &&
          event.action === 'labeled' &&
          event.label?.name === config.webhook.label &&
          event.issue?.state === 'open'
        ) {
          const input = normalizeIssue(event, delivery)!
          input.sourceProjectId = repo.projectId
          accepted =
            (await sources.get(repo.sourceId)!.submit(input)).kind !==
            'unmapped'
        } else if (eventName === 'pull_request' && event.action === 'closed')
          accepted = acceptMerge(store, event)
        runner.wake()
        res.writeHead(accepted ? 202 : 204)
        res.end()
      } catch (error) {
        ctx.logger.warn('Lylflow webhook rejected', error)
        const status =
          error instanceof LylflowError && error.code === 'LYLFLOW_SIGNATURE'
            ? 401
            : error instanceof LylflowError && error.code === 'LYLFLOW_LIMIT'
              ? 413
              : 503
        if (!res.headersSent) {
          res.writeHead(status)
          res.end()
        }
      } finally {
        release?.()
        requests.delete(req)
      }
    },
  })
  cleanups.push(async () => {
    closing = true
    intake.close()
    route()
    for (const request of requests) request.destroy()
    for (const disposers of commandDisposers.values())
      for (const dispose of disposers) dispose()
    for (const source of sources.values()) await source.close()
    await runner.close()
  })

  runner.wake()
}
