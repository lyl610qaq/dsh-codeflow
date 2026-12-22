/** Cordis Host composition for durable requirement execution and Wiki maintenance. */
import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-storage'
import '@deepseek-ai/dsh-host-webserver'
import '@deepseek-ai/dsh-commands'
import '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { resolve } from 'node:path'
import { ConfigSchema } from './config.ts'
import type { Config as PluginConfig } from './config.ts'
import { SqliteStore } from './sqlite-store.ts'
import { EvaluationStore } from './evaluation/store.ts'
import { EvaluationAdmission } from './evaluation/admission.ts'
import { EvaluationInvestigation } from './wiki/kb-protocol.ts'
import { createTaskEvidenceTools } from './evaluation/evidence-tools.ts'
import { createIntake } from './intake.ts'
import { createRunner } from './runner.ts'
import { createStages } from './stages.ts'
import { GitHubApi } from './github/api.ts'
import {
  acceptMerge,
  acceptIssueEvent,
  githubIssueReader,
  IssueEvent,
} from './github/issue-source.ts'
import { IssueWatch } from './github/issue-watch.ts'
import { GitHubInbox } from './github/inbox.ts'
import { receiveDelivery } from './github/receive.ts'
import { runDelivery } from './github/dispatcher.ts'
import { cutover, restoreIssue } from './github/recovery.ts'
import { eligibleIssue } from './github/issue-source.ts'
import { verifyEvent, WebhookAdmission } from './github/webhook.ts'
import { Wiki } from './wiki/provider.ts'
import { WikiIndex } from './wiki/vector-index.ts'
import { createEmbeddingProvider } from './wiki/embedding.ts'
import { startImport } from './wiki/init.ts'
import { acquireRootLocks } from './wiki/root-lock.ts'
import { ProjectCatalog } from './wiki/layout.ts'
import { IndexJobs } from './wiki/index-jobs.ts'
import { createKbApi } from './wiki/kb-api.ts'
import { createWikiAccess } from './wiki/kb-access.ts'
import { Migration } from './wiki/migration.ts'
import { WikiOperations } from './wiki/operations.ts'
import { WikiRefresh } from './wiki/refresh.ts'
import { WikiSnapshots } from './wiki/snapshots.ts'
import { fetchBase } from './github/transport.ts'
import { commandPort } from './subprocess.ts'
import { Task } from './store.ts'
import { digest } from './ids.ts'
import { z } from 'zod'
import { writeFile } from 'node:fs/promises'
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
  'agentPresets',
  'agentDefaultModel',
  'connection',
]
declare module '@deepseek-ai/dsh-storage' {
  interface StorageForms {
    lylflow: SqliteStore
  }
}
export const Config = ConfigSchema
export async function apply(ctx: Context, input: PluginConfig) {
  const config = ConfigSchema.parse(input)
  if (config.wikiWeb.access === 'host-owner')
    throw new LylflowError(
      'CONFIG',
      'This runtime cannot bind a Web connection to operatorSessionIds. Configure a local single-owner Host.',
    )
  const presets = ctx.get('agentPresets')
  if (!presets)
    throw new LylflowError(
      'CONFIG',
      'Load an Agent preset registry before Lylflow',
    )
  const preset = await presets.resolve(config.agentPreset)
  if (preset.broken)
    throw new LylflowError(
      'CONFIG',
      'Agent preset is unavailable. ' + preset.broken,
    )
  const locks = await acquireRootLocks(config, new AbortController().signal)
  config.dataRoot = locks.dataRoot
  config.wikiRoot = locks.wikiRoot
  const cleanups: (() => void | Promise<void>)[] = [() => locks.close()]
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
  try {
    await writeFile(
      resolve(config.dataRoot, 'config.v4-backup.json'),
      JSON.stringify(input, null, 2) + '\n',
      { flag: 'wx' },
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const store = new SqliteStore(
    resolve(config.dataRoot, 'lylflow.sqlite'),
    config.limits.maxRecordBytes,
    config.limits.sqliteCacheKiB,
  )
  cleanups.push(() => store.close())
  const managementOperations = new WikiOperations()
  cleanups.push(() => managementOperations.close())
  const catalog = new ProjectCatalog(config.dataRoot, config.wikiRoot, store)
  const evaluations = new EvaluationStore(store, config.evaluation)
  const wiki: Wiki = new Wiki(
    config.wikiRoot,
    store,
    {
      maxBytes: config.limits.wikiBytes,
      pageSize: config.limits.pageRows,
      pageBytes: config.limits.pageBytes,
      exclusive: config.exclusiveWiki,
      queuedWrites: config.wikiLimits.queuedWritesPerProject,
      historyVersions: config.wikiLimits.historyVersions,
    },
    catalog,
    new EvaluationAdmission(
      evaluations,
      () => config.evaluation,
      (input) => {
        const task = store.task(input.candidate.taskId)
        if (!task)
          throw new LylflowError(
            'EVALUATION_ADMISSION',
            'Evidence task is unavailable',
          )
        return createTaskEvidenceTools(input, {
          task,
          wiki,
          index,
          store: evaluations,
          config,
          commandPort: commandPort(ctx),
        })
      },
    ),
  )
  cleanups.push(() => wiki.close())
  await wiki.recover()
  for (const repo of new Set(
    config.repositories.map((repository) => repository.repoId),
  ))
    await wiki.refreshProject(repo)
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
    contextBytes: config.limits.contextBytes,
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
  cleanups.push(async () => {
    intake.close()
    for (const source of sources.values()) await source.close()
  })
  const watchers = new Map<string, IssueWatch>()
  const indexJobs = new IndexJobs(
    store,
    index,
    config.limits.pageRows,
    config.limits.pollMs,
  )
  indexJobs.reconcile(
    config.repositories.map((repo) => repo.repoId),
    config.embedding.model,
    config.embedding.dimensions,
  )
  const wikiRepositories = config.repositories.filter(
    (repo) => repo.knowledgeManifest,
  )
  const inbox =
    config.github.triggerMode === 'webhook'
      ? new GitHubInbox(store, config.github.delivery)
      : undefined
  inbox?.recover()
  async function refreshProject(
    repoId: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const repo = wikiRepositories.find((item) => item.repoId === repoId)!
    const port = commandPort(ctx)
    const commit = await fetchBase(
      port,
      config,
      repo,
      'wiki-refresh-' + repoId,
      () => credential(config.github.credentialRef),
      signal,
    )
    signal.throwIfAborted()
    return wiki.snapshotOperation(repoId, signal, async () => {
      signal.throwIfAborted()
      const active = new WikiSnapshots(wiki, config.wikiDisclosure).active(
        repoId,
      )
      const prior = inbox
        ? store.get(
            'github-snapshot-targets',
            repoId,
            z.object({
              commit: z.string(),
              id: z.string(),
              generation: z.number(),
              manifest: z.string(),
            }),
          )
        : undefined
      const current =
        active?.sourceCommit === commit &&
        !store.get('wiki-projection', repoId, z.boolean())
      const previous = prior?.id ? store.task(prior.id) : undefined
      if (
        prior?.commit === commit &&
        prior.manifest === repo.knowledgeManifest &&
        previous &&
        (previous.state !== 'completed' ||
          !store.get('wiki-projection', repoId, z.boolean()))
      )
        return prior.id
      const generation = (prior?.generation ?? 0) + 1
      if (
        current &&
        (!inbox || !prior || prior.manifest === repo.knowledgeManifest)
      ) {
        if (inbox)
          store.put('github-snapshot-targets', repoId, {
            commit,
            id: '',
            generation,
            manifest: repo.knowledgeManifest,
          })
        return
      }
      const id = digest(
        JSON.stringify([
          'wiki-refresh',
          repoId,
          commit,
          repo.knowledgeManifest,
          ...(inbox ? [generation] : []),
        ]),
      )
      store.transaction(() => {
        if (inbox)
          store.put('github-snapshot-targets', repoId, {
            commit,
            id,
            generation,
            manifest: repo.knowledgeManifest,
          })
        if (!store.task(id))
          store.put(
            'tasks',
            id,
            Task.parse({
              id,
              target: repo,
              input: {
                sourceProjectId: repo.projectId,
                externalRequirementId: id,
                revision: commit,
                deliveryKey: id,
                title: 'Refresh project Wiki',
                body: 'Compile the fixed project source manifest',
                sourceUrl: 'https://github.com/' + repo.repository,
              },
              state: 'writing_wiki',
              revision: 0,
              attempts: 0,
              nextAt: 0,
              evidence: {
                wikiRefresh: true,
                importCommit: commit,
                ...(inbox ? { githubSnapshot: generation } : {}),
              },
            }),
          )
      })
      return id
    })
  }
  const refresh = new WikiRefresh(
    store,
    wikiRepositories.map((repo) => repo.repoId),
    config.wikiDisclosure.snapshotPollMs,
    {
      async refresh(repoId, signal) {
        return !!(await refreshProject(repoId, signal))
      },
      report(error) {
        ctx.logger.warn(
          'Wiki refresh failed; inspect wiki-refresh storage status and repair the configured source',
          error,
        )
      },
    },
  )
  let preferEvent = true
  const runner: ReturnType<typeof createRunner> = createRunner(
    store,
    createStages(ctx, config, store, api, wiki, index, () =>
      credential(config.github.credentialRef),
    ),
    {
      ...config.limits,
      evaluationRetries: config.evaluation.infraRetries,
      mergeMaxBackoffMs: config.github.issueWatch.maxBackoffMs,
      webhook: !!inbox,
      mergeAttempts: config.github.delivery.maxAttempts,
    },
    {
      async runNext(signal): Promise<boolean> {
        const dispatch = () =>
          inbox
            ? runDelivery(
                inbox,
                {
                  config,
                  store,
                  sources,
                  runner,
                  api,
                  refresh: refreshProject,
                },
                signal,
              )
            : Promise.resolve(false)
        const first = preferEvent
        preferEvent = !preferEvent
        return (
          (first && (await dispatch())) ||
          (await wiki.resumeConflicts()) ||
          (await indexJobs.runNext(signal)) ||
          (inbox ? !first && (await dispatch()) : await refresh.runNext(signal))
        )
      },
    },
  )
  cleanups.push(() => runner.close())
  function taskStatus(id: string) {
    const task = runner.status(id)
    if (!task) return undefined
    const investigation = store.get(
      'evaluation-task-investigations:' + task.target.repoId,
      task.id,
      EvaluationInvestigation,
    )
    return investigation
      ? {
          ...task,
          evidence: {
            ...task.evidence,
            evaluationInvestigation: investigation,
          },
        }
      : task
  }
  for (const repo of config.repositories) {
    const source = sources.get(repo.sourceId)
    if (!source || inbox) continue
    const watcher = new IssueWatch({
      api,
      store,
      route: repo,
      label: config.webhook.label,
      source,
      config: config.github.issueWatch,
      wake: runner.wake,
      report: (error) =>
        ctx.logger.warn(
          'Lylflow Issue watcher stopped or degraded; inspect watch-status and repair configuration or storage',
          error,
        ),
    })
    watchers.set(JSON.stringify([repo.sourceId, repo.projectId]), watcher)
    cleanups.push(() => watcher.close())
  }
  let stopManagement: (() => void) | undefined
  const migration = new Migration(
    catalog,
    store,
    config.wikiLimits.scanFilesPerBatch,
    config.wikiLimits.scanBytesPerBatch,
  )
  async function initialize(repoId: string) {
    await catalog.writable(repoId)
    const repo = config.repositories.find((repo) => repo.repoId === repoId)
    if (!repo) throw new LylflowError('PROJECT', 'Repository is not configured')
    return startImport(store, repoId, repo)
  }
  const admission = new WebhookAdmission(
    config.webhook.maxRequests,
    config.webhook.maxBytes,
    config.webhook.maxBody,
  )
  const commandDisposers = new Map<string, (() => void)[]>()
  async function retryTask(id: string) {
    const task = store.task(id)
    if (task?.evidence.quarantined)
      throw new LylflowError(
        'FORBIDDEN',
        'Inspect quarantined checkout before recovery',
      )
    if (
      inbox &&
      task?.state === 'blocked' &&
      sources.has(task.target.sourceId) &&
      ['planning', 'implementing', 'verifying'].includes(task.resumeAt ?? '')
    ) {
      const current = await managementOperations.run((signal) =>
        eligibleIssue(
          api,
          task.target,
          task.input.externalRequirementId,
          config.webhook.label,
          AbortSignal.any([
            signal,
            AbortSignal.timeout(config.github.issueWatch.requestTimeoutMs),
          ]),
          task.input.deliveryKey,
        ),
      )
      if (!current || store.task(id)?.revision !== task.revision)
        throw new LylflowError(
          'STALE',
          'Issue eligibility or task state changed. Reconcile the Issue before retrying.',
        )
      if (
        current.title !== task.input.title ||
        current.body !== task.input.body
      ) {
        store.put('github-issue-history:' + id, String(task.revision), task)
        store.save(
          {
            ...task,
            input: current,
            resumeAt: 'planning',
            evidence: {
              checkoutRevision: task.revision + 1,
              issueChanged: true,
            },
            revision: task.revision + 1,
            error: 'Issue changed. Review before restarting planning.',
          },
          task.revision,
        )
        throw new LylflowError(
          'STALE',
          'Issue changed. Review the updated task before restarting planning.',
        )
      }
    }
    runner.retry(id)
  }
  function commands(agent: Agent) {
    if (
      !config.operatorSessionIds.includes(agent.id) ||
      commandDisposers.has(agent.id)
    )
      return
    const definitions = [
      {
        name: 'lylflow',
        description: 'Inspect GitHub Issue watcher status',
        handler: async (raw: string) => {
          const [command, projectId, revision, ...reason] = raw
            .trim()
            .split(/\s+/)
          if (inbox && command === 'cutover' && projectId) {
            const target = config.repositories.find(
              (r) => r.projectId === projectId && sources.has(r.sourceId),
            )
            if (!target)
              throw new LylflowError(
                'PROJECT',
                'GitHub project is not configured',
              )
            const page = await managementOperations.run((signal) =>
              cutover({
                target,
                store,
                config,
                api,
                inbox,
                actor: agent.id,
                signal: AbortSignal.any([
                  signal,
                  AbortSignal.timeout(
                    config.github.issueWatch.requestTimeoutMs,
                  ),
                ]),
              }),
            )
            runner.wake()
            return JSON.stringify({ phase: page.phase, pages: page.pages })
          }
          if (inbox && command === 'restore-issue' && projectId && revision) {
            await managementOperations.run((signal) =>
              restoreIssue({
                store,
                config,
                api,
                actor: agent.id,
                id: projectId,
                revision: Number(revision),
                reason: reason.join(' '),
                signal: AbortSignal.any([
                  signal,
                  AbortSignal.timeout(
                    config.github.issueWatch.requestTimeoutMs,
                  ),
                ]),
              }),
            )
            runner.wake()
            return 'Issue queued for replanning'
          }
          if (command !== 'watch-status' || !projectId)
            throw new LylflowError(
              'PROJECT',
              'Use /lylflow watch-status <projectId>',
            )
          if (inbox) {
            const project = config.repositories.find(
              (r) => r.projectId === projectId && sources.has(r.sourceId),
            )
            if (!project)
              throw new LylflowError(
                'PROJECT',
                'GitHub project is not configured',
              )
            return JSON.stringify({
              mode: 'webhook',
              projectId,
              ...inbox.status(project.repoId),
            })
          }
          const matches = [...watchers.values()]
            .map((watcher) => watcher.status())
            .filter((status) => status.projectId === projectId)
          if (!matches.length)
            throw new LylflowError(
              'PROJECT',
              'Issue watcher project is not configured',
            )
          return JSON.stringify(matches)
        },
      },
      {
        name: 'wiki-init',
        description: 'Initialize project Wiki from committed Markdown',
        handler: async (raw: string) => {
          const repo = config.repositories.find(
            (repo) => repo.repository === raw.trim(),
          )
          if (!repo)
            throw new LylflowError('PROJECT', 'Repository is not configured')
          const id = await initialize(repo.repoId)
          runner.wake()
          return id
        },
      },
      {
        name: 'wiki-migrate',
        description:
          'Plan or apply a copy-only migration of a configured project Wiki',
        handler: async (raw: string) => {
          const [repository, flag] = raw.trim().split(/\s+/)
          const repo = config.repositories.find(
            (repo) => repo.repository === repository,
          )
          if (!repo || (flag !== undefined && flag !== '--apply'))
            throw new LylflowError(
              'PROJECT',
              'Use /wiki-migrate owner/repository [--apply]',
            )
          if (!flag)
            return JSON.stringify(
              await managementOperations.run((signal) =>
                migration.plan(repo.repoId, signal),
              ),
            )
          const runId = store.get('migration-latest', repo.repoId, z.string())
          if (!runId)
            throw new LylflowError(
              'MIGRATION',
              'Run /wiki-migrate owner/repository to inspect a migration plan first',
            )
          const taskId = 'migration-' + runId
          if (!store.task(taskId))
            store.put('tasks', taskId, {
              id: taskId,
              target: repo,
              input: {
                sourceProjectId: repo.projectId,
                externalRequirementId: taskId,
                deliveryKey: taskId,
                revision: runId,
                title: 'Migrate project Wiki',
                body: runId,
                sourceUrl: 'https://github.com/' + repo.repository,
              },
              state: 'writing_wiki',
              revision: 0,
              attempts: 0,
              evidence: { wikiMigration: runId },
              nextAt: 0,
            })
          runner.wake()
          return taskId
        },
      },
      {
        name: 'wiki-migrate-status',
        description: 'Read a project Wiki migration checkpoint',
        handler: async (raw: string) =>
          JSON.stringify(migration.status(raw.trim())),
      },
      {
        name: 'wiki-init-status',
        description: 'Read Wiki initialization status',
        handler: async (raw: string) => JSON.stringify(taskStatus(raw.trim())),
      },
      {
        name: 'lylflow-status',
        description: 'Read requirement task status',
        handler: async (raw: string) => JSON.stringify(taskStatus(raw.trim())),
      },
      {
        name: 'wiki-init-retry',
        description: 'Retry a blocked Wiki initialization',
        handler: async (raw: string) => {
          await retryTask(raw.trim())
          return 'Retry queued'
        },
      },
      {
        name: 'lylflow-retry',
        description: 'Retry a blocked requirement task',
        handler: async (raw: string) => {
          const task = store.task(raw.trim())
          if (
            (!inbox || !sources.has(task?.target.sourceId ?? '')) &&
            task?.state === 'blocked' &&
            task.resumeAt === 'planning'
          ) {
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
          await retryTask(raw.trim())
          return 'Retry queued'
        },
      },
    ]
    const registered = definitions.map((definition) =>
      agent.ctx.get('commands')!.register({
        name: definition.name,
        description: definition.description,
        handler: (invocation) =>
          managementOperations.run(async (signal) => {
            signal.throwIfAborted()
            return {
              kind: 'success' as const,
              text: await definition.handler(invocation.rawInput),
            }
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
    registerSource(
      sourceId: string,
      reader: Parameters<typeof intake.register>[1],
    ) {
      const source = intake.register(sourceId, reader)
      return {
        ...source,
        async submit(...args: Parameters<typeof source.submit>) {
          const result = await source.submit(...args)
          runner.wake()
          return result
        },
      }
    },
    status: runner.status,
    retry: retryTask,
  })
  cleanups.push(() => disposeIntake())
  {
    const management = createKbApi({
      config,
      inbox,
      store,
      evaluations,
      wiki,
      catalog,
      initialize,
      wake: runner.wake,
      retry: retryTask,
      cancel: runner.cancel,
      authorize: createWikiAccess(ctx, config),
    })
    stopManagement = management.stopAdmission
    const unregister = ctx.webServer.register(management.route)
    cleanups.push(async () => {
      unregister()
      await management.close()
    })
  }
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
  const webhookTasks = new Set<Promise<void>>()
  const webhookControllers = new Set<AbortController>()
  const route = ctx.webServer.register({
    kind: 'exact',
    path: config.webhook.path,
    auth: 'anonymous',
    handler: async (req, res) => {
      let finished!: () => void
      const completion = new Promise<void>((resolve) => {
        finished = resolve
      })
      webhookTasks.add(completion)
      const controller = new AbortController()
      webhookControllers.add(controller)
      const expires = performance.now() + config.webhook.intakeTimeoutMs
      const deadline = setTimeout(
        () =>
          controller.abort(
            new LylflowError(
              'WEBHOOK_TIMEOUT',
              'Webhook intake deadline exceeded. Check delivery status and redeliver if needed.',
            ),
          ),
        config.webhook.intakeTimeoutMs,
      )
      const signal = controller.signal
      async function bounded<T>(operation: Promise<T>): Promise<T> {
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
      requests.add(req)
      req.setTimeout(config.webhook.intakeTimeoutMs, () =>
        controller.abort(
          new LylflowError('WEBHOOK_TIMEOUT', 'Issue intake deadline exceeded'),
        ),
      )
      let release: (() => void) | undefined
      try {
        if (req.method !== 'POST') {
          res.writeHead(405)
          res.end()
          return
        }
        release = admission.reserve()
        if (inbox) {
          if (closing) throw new LylflowError('CLOSED', 'Plugin is stopping')
          const keys = [
            'x-github-delivery',
            'x-github-event',
            'x-hub-signature-256',
            'content-type',
          ]
          if (keys.some((k) => (req.headersDistinct[k]?.length ?? 0) > 1)) {
            res.writeHead(400)
            res.end()
            return
          }
          const body = await admission.read(req, signal)
          const secret = await bounded(credential(config.webhook.secretRef))
          signal.throwIfAborted()
          const outcome = receiveDelivery(
            config,
            inbox,
            req.headers,
            body,
            secret,
            expires,
          )
          const status = performance.now() >= expires ? 503 : outcome
          res.writeHead(status)
          res.end()
          if (outcome === 202) runner.wake()
          if (status === 409 || status === 429 || status >= 500)
            ctx.logger.warn('GitHub delivery failed. HTTP ' + status)
          return
        }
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
          await admission.read(req, signal),
          signature,
          await bounded(credential(config.webhook.secretRef)),
          config.webhook.maxBody,
        )
        signal.throwIfAborted()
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
        if (eventName === 'issues') {
          accepted = await bounded(
            acceptIssueEvent(
              api,
              repo,
              event,
              delivery,
              config.webhook.label,
              sources.get(repo.sourceId)!,
              signal,
              () =>
                watchers
                  .get(JSON.stringify([repo.sourceId, repo.projectId]))
                  ?.wake(),
            ),
          )
        } else if (eventName === 'pull_request' && event.action === 'closed')
          accepted = acceptMerge(store, event)
        runner.wake()
        res.writeHead(accepted ? 202 : 204)
        res.end()
      } catch (error) {
        ctx.logger.warn('Lylflow webhook rejected', error)
        const status =
          error instanceof LylflowError && error.code === 'LYLFLOW_OVERLOAD'
            ? 429
            : error instanceof LylflowError &&
                error.code === 'LYLFLOW_SIGNATURE'
              ? 401
              : error instanceof LylflowError && error.code === 'LYLFLOW_LIMIT'
                ? 413
                : 503
        if (!res.headersSent) {
          res.writeHead(status)
          res.end()
        }
      } finally {
        clearTimeout(deadline)
        webhookControllers.delete(controller)
        release?.()
        requests.delete(req)
        webhookTasks.delete(completion)
        finished()
      }
    },
  })
  cleanups.push(async () => {
    closing = true
    stopManagement?.()
    route()
    for (const controller of webhookControllers)
      controller.abort(new LylflowError('CLOSED', 'Plugin is stopping'))
    const stopping = [...watchers.values()].map((watcher) => watcher.close())
    for (const request of requests) request.destroy()
    await Promise.all([...stopping, ...webhookTasks])
    await managementOperations.close()
    intake.close()
    for (const disposers of commandDisposers.values())
      for (const dispose of disposers) dispose()
    for (const source of sources.values()) await source.close()
    await runner.close()
  })

  runner.wake()
  for (const watcher of watchers.values()) watcher.start()
}
