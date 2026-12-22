/** dsh-kb's HTTP protocol delegates project reads and writes to the same provider. */
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage } from 'node:http'
import { open, opendir, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { z } from 'zod'
import type { Config } from '../config.ts'
import type { SqliteStore } from '../sqlite-store.ts'
import type { Wiki } from './provider.ts'
import { ProjectCatalog, resolveProjectPath } from './layout.ts'
import { authorizeWiki } from './kb-access.ts'
import {
  SaveDocument,
  ResolveConflict,
  Revision,
  evaluationSummary,
  KnowledgeSummary,
  EvaluationRetry,
  EvaluationInvestigation,
} from './kb-protocol.ts'
import type { PageEvaluation, EvaluationSummary } from './kb-protocol.ts'
import type { EvaluationStore } from '../evaluation/store.ts'
import { evaluationRevisionStatus } from '../evaluation/eligibility.ts'
import { queueEvaluatedResolution } from '../evaluation/conflicts.ts'
import { redactEvidenceText } from '../evaluation/evidence-tools.ts'
import { WebhookAdmission } from '../github/webhook.ts'
import type { GitHubInbox } from '../github/inbox.ts'
import { manageEvents } from '../github/admin.ts'
import { LylflowError } from '../error.ts'
import { digest } from '../ids.ts'
import { archive } from './project.ts'
import { WikiTasks } from './kb-tasks.ts'
import type { State } from '../store.ts'
const queueStatus: Record<
  State,
  'running' | 'queued' | 'done' | 'failed' | 'skipped'
> = {
  queued: 'queued',
  planning: 'running',
  implementing: 'running',
  verifying: 'running',
  publishing: 'running',
  awaiting_merge: 'running',
  writing_wiki: 'running',
  indexing: 'running',
  completed: 'done',
  blocked: 'failed',
  cancelled: 'skipped',
}

export function createKbApi(options: {
  config: Config
  store: SqliteStore
  wiki: Wiki
  catalog: ProjectCatalog
  evaluations?: EvaluationStore
  inbox?: GitHubInbox
  initialize(repo: string): Promise<string>
  wake(): void
  retry?(id: string): void | Promise<void>
  cancel?(id: string, paused: boolean): Promise<void>
  authorize?(req: IncomingMessage, authenticated: boolean): void
}) {
  const { config, store, wiki, catalog } = options
  const admission = new WebhookAdmission(
    config.wikiLimits.requests,
    config.wikiLimits.inflightBytes,
    config.wikiLimits.requestBytes,
  )
  const controller = new AbortController()
  const active = new Set<Promise<void>>()
  const requests = new Set<import('node:http').IncomingMessage>()
  let closing = false
  const tasks = new WikiTasks(store, config)
  async function filePath(
    layout: Awaited<ReturnType<ProjectCatalog['resolve']>>,
    relative: string,
  ) {
    if (relative === 'wiki' || relative.startsWith('wiki/'))
      return resolveProjectPath(layout, 'wiki', relative.slice(5))
    if (relative === 'raw' || relative.startsWith('raw/'))
      return resolveProjectPath(layout, 'raw', relative.slice(4))
    return resolveProjectPath(layout, 'root', relative)
  }
  async function readText(path: string) {
    const file = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(config.limits.wikiBytes + 1)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      if (bytesRead > config.limits.wikiBytes)
        throw new LylflowError(
          'LIMIT',
          'File exceeds the configured document limit',
        )
      return buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      await file.close()
    }
  }
  function pageId(repo: string, path: string) {
    if (
      !/^wiki\/(sources|components|concepts|decisions|changes)\/[a-z0-9][a-z0-9/-]*\.md$/.test(
        path,
      )
    )
      throw new LylflowError(
        'PATH',
        'Only project Wiki pages can be changed here',
      )
    return 'projects/repo-' + repo + '/' + path.slice(5, -3)
  }
  const route: WebRoute = {
    kind: 'prefix',
    path: '/dsh-kb/api',
    auth: 'required',
    handler(req, res, peer) {
      requests.add(req)
      const work = (async () => {
        let release: (() => void) | undefined
        function send(status: number, value: unknown) {
          if (!res.destroyed) {
            res.writeHead(status, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(JSON.stringify(value))
          }
        }
        try {
          if (closing)
            throw new LylflowError('CLOSED', 'Wiki management is stopping')
          if (options.authorize) options.authorize(req, peer !== undefined)
          else authorizeWiki(config, req, peer !== undefined)
          release = admission.reserve()
          req.setTimeout(config.wikiLimits.operationTimeoutMs, () =>
            req.destroy(),
          )
          const url = new URL(req.url ?? '/', 'http://localhost')
          const path = url.pathname.slice(route.path.length)
          const q = url.searchParams
          if (req.method === 'GET' && path === '/kbs') {
            const repos = new Map(
              config.repositories.map((repo) => [repo.repoId, repo]),
            )
            send(200, {
              ok: true,
              kbs: [...repos.values()].map((repo) => ({
                id: 'repo-' + repo.repoId,
                name: repo.repository,
                kind: 'material',
                distillEnabled: true,
              })),
            })
            return
          }
          const kb = q.get('kb')
          if (!kb)
            throw new LylflowError('INPUT', 'Select a project knowledge base')
          const repository = config.repositories.find(
            (repo) => 'repo-' + repo.repoId === kb,
          )
          if (!repository)
            throw new LylflowError(
              'FORBIDDEN',
              'Project knowledge base is not configured',
            )
          const repo = repository.repoId
          const layout = await catalog.resolve(repo)
          if (
            req.method === 'GET' &&
            (path === '/evaluations/investigation' ||
              path === '/evaluations/checks')
          ) {
            const runId = q.get('runId') ?? ''
            const kind = path.endsWith('/checks') ? 'checks' : 'observations'
            let after = ''
            const rawCursor = q.get('cursor')
            if (rawCursor) {
              if (rawCursor.length > 2048)
                throw new LylflowError(
                  'INPUT',
                  'Investigation cursor exceeds its limit',
                )
              const cursor = z
                .object({
                  version: z.literal(1),
                  repo: z.string(),
                  runId: z.string(),
                  kind: z.enum(['checks', 'observations']),
                  after: z.string(),
                })
                .parse(
                  JSON.parse(
                    Buffer.from(rawCursor, 'base64url').toString('utf8'),
                  ),
                )
              if (
                cursor.repo !== repo ||
                cursor.runId !== runId ||
                cursor.kind !== kind
              )
                throw new LylflowError(
                  'INPUT',
                  'Investigation cursor belongs to another project, run or evidence list',
                )
              after = cursor.after
            }
            const evaluations = options.evaluations
            const state = evaluations?.investigation(repo, runId)
            if (!evaluations || !state || state.runId !== runId)
              throw new LylflowError(
                'NOT_FOUND',
                'Investigation is unavailable in this project',
              )
            const limit = Math.min(config.limits.pageRows, 1000)
            const page =
              kind === 'checks'
                ? evaluations.checks(repo, runId, after, limit)
                : evaluations.observations(repo, runId, after, limit)
            const items = []
            let last = after
            const base = {
              ok: true,
              kbId: kb,
              runId,
              ...(kind === 'observations' ? { state } : {}),
            }
            let bytes = Buffer.byteLength(JSON.stringify(base)) + 2300
            if (bytes > config.limits.pageBytes)
              throw new LylflowError(
                'LIMIT',
                'Investigation state exceeds the response page budget',
              )
            for (const raw of page.items) {
              let item
              let id
              if ('excerpt' in raw) {
                if (raw.repoId !== repo)
                  throw new LylflowError(
                    'EVALUATION_STORAGE',
                    'Observation belongs to another project',
                  )
                const { contentRef: _contentRef, ...observation } = raw
                item = {
                  ...observation,
                  excerpt: redactEvidenceText(observation.excerpt),
                }
                id = raw.checkId
              } else {
                if (raw.runId !== runId)
                  throw new LylflowError(
                    'EVALUATION_STORAGE',
                    'Check belongs to another investigation',
                  )
                item = raw
                id = raw.request.checkId
              }
              const size = Buffer.byteLength(JSON.stringify(item)) + 1
              if (bytes + size > config.limits.pageBytes) {
                if (!items.length)
                  throw new LylflowError(
                    'LIMIT',
                    'Investigation exceeds the response page budget',
                  )
                break
              }
              items.push(item)
              bytes += size
              last = id
            }
            const hasMore =
              items.length < page.items.length || page.nextCursor !== undefined
            const nextCursor =
              hasMore && last !== after
                ? Buffer.from(
                    JSON.stringify({
                      version: 1,
                      repo,
                      runId,
                      kind,
                      after: last,
                    }),
                  ).toString('base64url')
                : undefined
            send(200, { ...base, items, nextCursor })
            return
          }
          if (req.method === 'GET' && path === '/evaluations/report') {
            const report = options.evaluations?.report(
              repo,
              q.get('reportId') ?? '',
            )
            if (
              !report ||
              report.repoId !== repo ||
              !report.pageId.startsWith('projects/repo-' + repo + '/')
            )
              throw new LylflowError(
                'NOT_FOUND',
                'Evaluation report is unavailable in this project',
              )
            send(200, { ok: true, report })
            return
          }
          if (req.method === 'GET' && path === '/evaluations') {
            const taskId = q.get('taskId') ?? ''
            let after = ''
            const rawCursor = q.get('cursor')
            if (rawCursor) {
              if (rawCursor.length > 2048)
                throw new LylflowError(
                  'INPUT',
                  'Evaluation cursor exceeds its limit',
                )
              const cursor = z
                .object({
                  version: z.literal(1),
                  repo: z.string(),
                  taskId: z.string(),
                  after: z.string(),
                })
                .parse(
                  JSON.parse(
                    Buffer.from(rawCursor, 'base64url').toString('utf8'),
                  ),
                )
              if (cursor.repo !== repo || cursor.taskId !== taskId)
                throw new LylflowError(
                  'INPUT',
                  'Evaluation cursor belongs to another project or task filter',
                )
              after = cursor.after
            }
            const rows = options.evaluations
              ? store.page(
                  'evaluation-reports:' + repo,
                  after,
                  config.limits.pageRows,
                  config.limits.pageBytes,
                )
              : []
            const items: EvaluationSummary[] = []
            let bytes = 64
            let last = after
            for (const row of rows) {
              const report = options.evaluations!.report(repo, row.id)
              if (
                !report ||
                report.repoId !== repo ||
                !report.pageId.startsWith('projects/repo-' + repo + '/')
              )
                throw new LylflowError(
                  'EVALUATION_STORAGE',
                  'Stored evaluation report differs from its project',
                )
              if (taskId && report.taskId !== taskId) {
                last = row.id
                continue
              }
              const summary = evaluationSummary(report)
              const size = Buffer.byteLength(JSON.stringify(summary)) + 1
              if (bytes + size > config.limits.pageBytes) {
                if (!items.length)
                  throw new LylflowError(
                    'LIMIT',
                    'Evaluation summary exceeds the response page budget',
                  )
                break
              }
              items.push(summary)
              bytes += size
              last = row.id
            }
            const nextCursor =
              last !== after
                ? Buffer.from(
                    JSON.stringify({
                      version: 1,
                      repo,
                      taskId,
                      after: last,
                    }),
                  ).toString('base64url')
                : undefined
            send(200, { ok: true, kbId: kb, items, nextCursor })
            return
          }
          let input: unknown
          if (
            req.method !== 'GET' &&
            req.method !== 'HEAD' &&
            path !== '/upload'
          )
            input = JSON.parse((await admission.read(req)).toString('utf8'))
          if (path.startsWith('/github/')) {
            const result = manageEvents({
              config,
              inbox: options.inbox,
              repo,
              method: req.method,
              path,
              input,
              cursor: q.get('cursor') ?? undefined,
              wake: options.wake,
            })
            send(200, result)
            return
          }
          if (req.method === 'POST' && path === '/upload') {
            await catalog.writable(repo)
            const name = q.get('name') ?? ''
            if (
              !/^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,127}$/u.test(name) ||
              /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name) ||
              !config.wikiLimits.allowedUploadExtensions.includes(
                extname(name).toLowerCase(),
              )
            )
              throw new LylflowError(
                'INPUT',
                'Choose an allowed text file with a safe file name',
              )
            const text = new TextDecoder('utf-8', { fatal: true }).decode(
              await admission.read(req),
            )
            const hash = digest(text)
            const relative = 'uploads/' + hash + '/' + name
            await archive(config.wikiRoot, repo, relative, text)
            const taskId = tasks.submit(repo, relative, {
              kind: 'upload',
              rawPath: relative,
              sourceDigest: hash,
            })
            send(201, { ok: true, rel: 'raw/' + relative, taskId })
            options.wake()
            return
          }
          if (req.method === 'POST' && path === '/feedback') {
            const request = Revision.extend({
              path: z.string(),
              note: z.string().min(1),
              auto: z.boolean().default(false),
            }).parse(input)
            const id = pageId(repo, request.path)
            const page = await wiki.read(id)
            if (!page || page.digest !== request.expectedDigest)
              throw new LylflowError(
                'STALE',
                'Page changed before feedback was submitted',
              )
            if (!store.get('page-evidence', id, z.unknown()))
              throw new LylflowError(
                'STALE',
                'This page has no recorded source evidence for automated feedback',
              )
            await catalog.writable(repo)
            const hash = digest(request.note)
            const relative = 'feedback/' + hash + '.md'
            await archive(config.wikiRoot, repo, relative, request.note)
            if (!request.auto) {
              send(201, { ok: true, rel: 'raw/' + relative, run: false })
              return
            }
            const taskId = tasks.submit(repo, request.operationId, {
              kind: 'feedback',
              rawPath: relative,
              sourceDigest: hash,
              pageId: id,
              expectedDigest: request.expectedDigest ?? undefined,
            })
            send(202, { ok: true, taskId, run: true })
            options.wake()
            return
          }
          if (req.method === 'GET' && path === '/status') {
            send(200, {
              ok: true,
              root: layout.root,
              exists: true,
              kb: {
                id: kb,
                name: repository.repository,
                kind: 'material',
              },
              layoutVersion: layout.version,
              migrationRequired: layout.version === 1,
              exclusiveWiki: config.exclusiveWiki,
              pollMs: config.limits.pollMs,
              counts: { wiki: store.count('pages:' + repo), raw: null },
            })
            return
          }
          if (req.method === 'POST' && path === '/initialize') {
            await catalog.writable(repo)
            send(202, { ok: true, taskId: await options.initialize(repo) })
            options.wake()
            return
          }
          if (req.method === 'GET' && path === '/tree') {
            const relative = q.get('path') || 'wiki'
            if (!['wiki', 'raw'].includes(relative.split('/')[0]!))
              throw new LylflowError('PATH', 'Invalid tree root')
            const directory = await filePath(layout, relative)
            const entries: { name: string; type: string }[] = []
            let handle
            try {
              handle = await opendir(directory)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw error
            }
            if (handle)
              for await (const entry of handle) {
                controller.signal.throwIfAborted()
                if (
                  entry.name <= (q.get('cursor') ?? '') ||
                  entry.isSymbolicLink()
                )
                  continue
                entries.push({
                  name: entry.name,
                  type: entry.isDirectory() ? 'dir' : 'file',
                })
                entries.sort((a, b) => (a.name < b.name ? -1 : 1))
                if (entries.length > config.limits.pageRows) entries.pop()
              }
            send(200, {
              ok: true,
              dir: relative,
              entries,
              nextCursor: entries.at(-1)?.name,
            })
            return
          }
          if (
            req.method === 'GET' &&
            (path === '/doc' || path === '/file' || path === '/schema')
          ) {
            const relative =
              path === '/schema' ? 'schema.md' : (q.get('path') ?? '')
            if (
              !/^(wiki\/|raw\/|schema\.md$|purpose\.md$|index\.md$|log\.md$)/.test(
                relative,
              )
            )
              throw new LylflowError('PATH', 'Invalid project file')
            const file = await filePath(layout, relative)
            const text = await readText(file)
            const hash = digest(text)
            res.setHeader('ETag', '"' + hash + '"')
            if (path === '/file') {
              res.writeHead(200, {
                'content-type': 'text/plain; charset=utf-8',
                'x-content-type-options': 'nosniff',
              })
              res.end(text)
            } else if (path === '/schema')
              send(200, { ok: true, text, digest: hash, exists: true })
            else {
              const id = relative.startsWith('wiki/')
                ? pageId(repo, relative)
                : undefined
              const page = id ? await wiki.read(id) : null
              if (page && page.digest !== hash)
                throw new LylflowError(
                  'STALE',
                  'Page changed while loading; refresh to read its current revision',
                )
              const pending = id
                ? store.get(
                    'wiki-index',
                    id,
                    z.object({ error: z.string().optional() }),
                  )
                : undefined
              let evaluation: PageEvaluation = { status: 'unassessed' }
              if (id && page) {
                const generation =
                  store.get(
                    'wiki-generations',
                    id,
                    z.number().int().nonnegative(),
                  ) ?? 0
                const report = wiki.admission?.currentReport(
                  repo,
                  id,
                  hash,
                  generation,
                )
                const status = evaluationRevisionStatus(
                  store,
                  repo,
                  id,
                  hash,
                  generation,
                )
                if (status) evaluation = { status }
                else if (report)
                  evaluation = {
                    status: 'assessed',
                    summary: evaluationSummary(report),
                  }
              }
              send(200, {
                ok: true,
                doc: {
                  rel: relative,
                  kind: extname(relative) === '.md' ? 'md' : 'text',
                  body: page ? '# ' + page.title + '\n\n' + page.body : text,
                  text,
                  digest: hash,
                  frontmatter: page?.frontmatter ?? {},
                  evaluation,
                  canFeedback: id
                    ? !!store.get('page-evidence', id, z.unknown())
                    : false,
                  indexStatus: pending
                    ? pending.error
                      ? 'failed'
                      : 'pending'
                    : undefined,
                  mtime: (await stat(file)).mtimeMs,
                },
              })
            }
            return
          }
          if (req.method === 'PUT' && (path === '/doc' || path === '/schema')) {
            if (
              !input ||
              typeof input !== 'object' ||
              !('expectedDigest' in input)
            ) {
              send(428, {
                ok: false,
                error: 'Read the document revision before saving',
              })
              return
            }
            const request = SaveDocument.parse(
              path === '/schema' ? { ...input, path: 'schema.md' } : input,
            )
            const id =
              request.path === 'schema.md' || request.path === 'purpose.md'
                ? 'projects/repo-' +
                  repo +
                  '/rules/' +
                  request.path.slice(0, -3)
                : pageId(repo, request.path)
            const lines = request.text.split('\n')
            const result = await wiki.mutate(
              {
                kind: path === '/schema' ? 'write-rule' : 'write-page',
                id,
                title: lines[0]?.replace(/^# /, '') ?? '',
                text: lines.slice(2).join('\n'),
                sourceText: request.text,
                expectedDigest: request.expectedDigest,
                operationId: request.operationId,
              },
              controller.signal,
            )
            send(result.kind === 'conflict' ? 409 : 200, {
              ok: result.kind === 'written',
              ...result,
            })
            options.wake()
            return
          }
          if (req.method === 'DELETE' && path === '/doc') {
            const request = Revision.parse(input)
            if (!request.expectedDigest) {
              send(428, {
                ok: false,
                error: 'Read the document revision before deleting',
              })
              return
            }
            send(200, {
              ok: true,
              removed: await wiki.remove(
                pageId(repo, q.get('path') ?? ''),
                request.expectedDigest,
              ),
            })
            return
          }
          if (req.method === 'GET' && path === '/history') {
            const id = pageId(repo, q.get('path') ?? '')
            send(200, {
              ok: true,
              digest: (await wiki.read(id))?.digest ?? null,
              ...wiki.history(
                repo,
                id,
                q.get('cursor') ?? '',
                config.limits.pageRows,
              ),
            })
            return
          }
          if (req.method === 'GET' && path === '/history/file') {
            const snapshot = wiki.snapshot(
              repo,
              pageId(repo, q.get('path') ?? ''),
              q.get('ts') ?? '',
            )
            send(200, {
              ok: true,
              text:
                snapshot.text ?? '# ' + snapshot.title + '\n\n' + snapshot.body,
            })
            return
          }
          if (req.method === 'POST' && path === '/history/restore') {
            const request = Revision.extend({
              path: z.string(),
              ts: z.string(),
            }).parse(input)
            const id = pageId(repo, request.path)
            const snapshot = wiki.snapshot(repo, id, request.ts)
            const result = await wiki.mutate(
              {
                kind: 'restore',
                id,
                title: snapshot.title,
                text: snapshot.body,
                sourceText: snapshot.text,
                expectedDigest: request.expectedDigest,
                operationId: request.operationId,
              },
              controller.signal,
            )
            send(result.kind === 'written' ? 200 : 409, {
              ok: result.kind === 'written',
              ...result,
            })
            options.wake()
            return
          }
          if (req.method === 'GET' && path === '/trash') {
            const rows = store.page(
              'wiki-trash:' + repo,
              q.get('cursor') ?? '',
              config.limits.pageRows,
              config.limits.pageBytes,
            )
            send(200, {
              ok: true,
              items: rows.map((row) => {
                const page = wiki.trash(repo, row.id)!
                return {
                  entry: row.id,
                  rel: 'wiki/' + row.id.split('/').slice(2).join('/') + '.md',
                  title: page.title,
                  digest: page.digest,
                  size: Buffer.byteLength(page.text ?? page.body),
                }
              }),
              nextCursor: rows.at(-1)?.id,
            })
            return
          }
          if (
            req.method === 'POST' &&
            (path === '/trash/restore' || path === '/trash/purge')
          ) {
            const request = Revision.extend({ entry: z.string() }).parse(input)
            if (!request.entry.startsWith('projects/repo-' + repo + '/'))
              throw new LylflowError(
                'FORBIDDEN',
                'Trash entry belongs to another project',
              )
            pageId(
              repo,
              'wiki/' + request.entry.split('/').slice(2).join('/') + '.md',
            )
            const operationKey = repo + '/' + request.operationId
            const inputDigest = digest(JSON.stringify([path, request]))
            const previous = store.get(
              'wiki-trash-operations',
              operationKey,
              z.string(),
            )
            if (previous) {
              if (previous !== inputDigest)
                throw new LylflowError(
                  'STALE',
                  'Operation ID has different input',
                )
              send(200, { ok: true })
              return
            }
            const snapshot = wiki.trash(repo, request.entry)
            if (!snapshot)
              throw new LylflowError('NOT_FOUND', 'Trash entry is unavailable')
            if (path === '/trash/restore') {
              const result = await wiki.mutate(
                {
                  kind: 'write-page',
                  id: snapshot.id,
                  title: snapshot.title,
                  text: snapshot.body,
                  sourceText: snapshot.text,
                  expectedDigest: request.expectedDigest,
                  operationId: request.operationId,
                },
                controller.signal,
              )
              if (result.kind === 'conflict') {
                send(409, { ok: false, ...result })
                return
              }
              options.wake()
            } else if (request.expectedDigest !== snapshot.digest)
              throw new LylflowError('STALE', 'Trash entry revision changed')
            store.transaction(() => {
              store.delete('wiki-trash:' + repo, request.entry)
              store.put('wiki-trash-operations', operationKey, inputDigest)
            })
            send(200, { ok: true })
            return
          }
          if (req.method === 'POST' && path === '/trash/purge-all') {
            let cursor = ''
            for (;;) {
              const rows = store.page(
                'wiki-trash:' + repo,
                cursor,
                config.limits.pageRows,
                config.limits.pageBytes,
              )
              if (!rows.length) break
              for (const row of rows) {
                controller.signal.throwIfAborted()
                store.delete('wiki-trash:' + repo, row.id)
                cursor = row.id
              }
            }
            send(200, { ok: true })
            return
          }
          if (req.method === 'GET' && path === '/queue') {
            const stats = {
              running: 0,
              queued: 0,
              done: 0,
              failed: 0,
              skipped: 0,
            }
            for (const row of store.taskStateCounts(repo))
              stats[queueStatus[row.state]] += row.count
            const taskId = q.get('taskId')
            const rows = taskId
              ? store.task(taskId)
                ? [{ id: taskId }]
                : []
              : store.page(
                  'tasks',
                  q.get('cursor') ?? '',
                  config.limits.pageRows,
                  config.limits.pageBytes,
                )
            const items = rows
              .map((row) => store.task(row.id)!)
              .filter((task) => task.target.repoId === repo)
            send(200, {
              ok: true,
              enabled: true,
              paused: store.get('wiki-paused', repo, z.boolean()) ?? false,
              stats,
              items: items.map((task) => ({
                id: task.id,
                name: task.input.title,
                rel: task.input.title,
                kbId: kb,
                status: queueStatus[task.state],
                note: task.state,
                retryable: task.state === 'blocked',
                error: task.error,
                taskId: task.id,
                knowledgeSummary: KnowledgeSummary.safeParse(
                  task.evidence.knowledgeSummary,
                ).data,
                evaluationRetry: EvaluationRetry.safeParse(
                  task.evidence.evaluationRetry,
                ).data,
                evaluationInvestigation:
                  store.get(
                    'evaluation-task-investigations:' + repo,
                    task.id,
                    EvaluationInvestigation,
                  ) ??
                  EvaluationInvestigation.safeParse(
                    task.evidence.evaluationInvestigation,
                  ).data,
              })),
              feedback: [],
              nextCursor: taskId ? undefined : rows.at(-1)?.id,
            })
            return
          }
          if (req.method === 'POST' && path.startsWith('/queue/')) {
            const request = z
              .object({
                id: z.string().optional(),
                paused: z.boolean().optional(),
              })
              .parse(input)
            if (path === '/queue/pause') {
              store.put('wiki-paused', repo, request.paused ?? true)
            } else {
              const task = request.id ? store.task(request.id) : undefined
              if (!task || task.target.repoId !== repo)
                throw new LylflowError(
                  'FORBIDDEN',
                  'Task belongs to another project',
                )
              if (path === '/queue/retry' && options.retry)
                await options.retry(task.id)
              else if (path === '/queue/cancel' && options.cancel)
                await options.cancel(task.id, false)
              else
                throw new LylflowError(
                  'NOT_FOUND',
                  'Queue operation is unavailable',
                )
            }
            send(200, { ok: true })
            options.wake()
            return
          }
          if (req.method === 'GET' && path === '/models') {
            send(200, { ok: true, providers: [] })
            return
          }
          if (req.method === 'GET' && path === '/autodistill') {
            send(200, {
              ok: true,
              settings: { enabled: true },
              route: config.agentPreset,
            })
            return
          }
          if (req.method === 'PUT' && path === '/autodistill')
            throw new LylflowError(
              'FORBIDDEN',
              'Configure the agent preset and budgets in the Lylflow deployment configuration',
            )
          if (req.method === 'GET' && path === '/schema/default') {
            send(200, {
              ok: true,
              text: '# Wiki schema\n\nUse project-local pages and cite immutable sources.\n',
            })
            return
          }
          if (
            req.method === 'POST' &&
            (path === '/kb/delete' || path === '/kb/update' || path === '/kb')
          )
            throw new LylflowError(
              'FORBIDDEN',
              'Manage project mappings in the Lylflow deployment configuration and use Initialize Wiki for configured projects',
            )
          if (req.method === 'GET' && path === '/conflicts') {
            send(200, {
              ok: true,
              ...wiki.conflicts(
                repo,
                q.get('cursor') ?? '',
                config.limits.pageRows,
              ),
            })
            return
          }
          if (req.method === 'GET' && path === '/conflicts/file') {
            send(200, {
              ok: true,
              ...(await wiki.candidate(repo, q.get('candidateId') ?? '')),
            })
            return
          }
          if (req.method === 'POST' && path === '/conflicts/resolve') {
            const request = ResolveConflict.parse(input)
            const conflict = store.get(
              'conflicts:' + repo,
              request.candidateId,
              z.object({ evaluated: z.unknown().optional() }),
            )
            const automatic =
              conflict?.evaluated !== undefined ||
              store.get(
                'evaluation-conflict-candidates:' + repo,
                request.candidateId,
                z.unknown(),
              ) !== undefined
            if (automatic) {
              if (!options.evaluations)
                throw new LylflowError(
                  'EVALUATION_REQUIRED',
                  'Automatic conflict evaluation is unavailable',
                )
              const result = await queueEvaluatedResolution(
                { ...request, repoId: repo },
                { wiki, evaluations: options.evaluations },
              )
              send(result.state === 'queued' ? 202 : 200, {
                ok: true,
                result,
              })
              options.wake()
              return
            }
            send(200, {
              ok: true,
              result: await wiki.resolveConflict(
                repo,
                request.candidateId,
                request.decision,
                request.expectedDigest,
                request.operationId,
              ),
            })
            options.wake()
            return
          }
          if (req.method === 'GET' && path === '/search') {
            const rows = store.page(
              'pages:' + repo,
              q.get('cursor') ?? '',
              config.limits.pageRows,
              config.limits.pageBytes,
            )
            const hits = []
            let bytes = 0
            for (const row of rows) {
              controller.signal.throwIfAborted()
              if (
                z.object({ pending: z.boolean().optional() }).parse(row.value)
                  .pending
              )
                continue
              const page = await wiki.read(row.id)
              if (
                !page ||
                !page.body
                  .toLowerCase()
                  .includes((q.get('q') ?? '').toLowerCase())
              )
                continue
              const excerpt = page.body.slice(
                0,
                Math.floor(config.limits.contextBytes / 6),
              )
              const hit = {
                rel: 'wiki/' + row.id.split('/').slice(2).join('/') + '.md',
                title: page.title,
                lines: [{ line: 1, text: excerpt }],
                digest: page.digest,
              }
              bytes += Buffer.byteLength(JSON.stringify(hit))
              if (bytes > config.limits.pageBytes)
                throw new LylflowError(
                  'LIMIT',
                  'Search response exceeds the page budget',
                )
              hits.push(hit)
            }
            send(200, { ok: true, hits, nextCursor: rows.at(-1)?.id })
            return
          }
          throw new LylflowError(
            'NOT_FOUND',
            'This Wiki operation is unavailable',
          )
        } catch (error) {
          const code = error instanceof LylflowError ? error.code : ''
          const status =
            code === 'LYLFLOW_UNAUTHENTICATED'
              ? 401
              : code === 'LYLFLOW_FORBIDDEN'
                ? 403
                : code === 'LYLFLOW_STALE' ||
                    code === 'LYLFLOW_WIKI_MIGRATION_REQUIRED'
                  ? 409
                  : code === 'LYLFLOW_LIMIT'
                    ? 413
                    : code === 'LYLFLOW_NOT_FOUND' ||
                        (error as NodeJS.ErrnoException).code === 'ENOENT'
                      ? 404
                      : error instanceof z.ZodError ||
                          error instanceof SyntaxError ||
                          code === 'LYLFLOW_INPUT' ||
                          code === 'LYLFLOW_PATH'
                        ? 400
                        : 503
          send(status, {
            ok: false,
            code,
            error:
              error instanceof Error ? error.message : 'Wiki request failed',
          })
        } finally {
          release?.()
          requests.delete(req)
        }
      })()
      active.add(work)
      void work.then(
        () => active.delete(work),
        () => active.delete(work),
      )
      return work
    },
  }
  return {
    route,
    stopAdmission() {
      closing = true
    },
    async close() {
      closing = true
      controller.abort()
      for (const req of requests) req.destroy()
      await Promise.all(active)
    },
  }
}
