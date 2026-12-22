/** Host stages pin commits, verify independently, and checkpoint external effects. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { SessionId } from '@deepseek-ai/dsh-session'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import '@deepseek-ai/dsh-experimental-worktree'
import { randomUUID } from 'node:crypto'
import { stat, realpath, open } from 'node:fs/promises'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type { Config } from './config.ts'
import type { Task } from './store.ts'
import type { SqliteStore } from './sqlite-store.ts'
import type { Stages } from './runner.ts'
import type { GitHubApi } from './github/api.ts'
import { verifyPull, publishDraft } from './github/delivery.ts'
import { eligibleIssue } from './github/issue-source.ts'
import { Git } from './git.ts'
import { commandPort } from './subprocess.ts'
import { runChild } from './dsh-agents.ts'
import {
  profileDigest,
  verifyCandidate,
  verificationAllowsPublish,
} from './verify.ts'
import { LylflowError } from './error.ts'
import type { Wiki } from './wiki/provider.ts'
import { WikiIndex } from './wiki/vector-index.ts'
import { archive, projectRules } from './wiki/project.ts'
import { digest } from './ids.ts'
import { readMergeEvidence } from './github/merge-evidence.ts'
import { pushCandidate, fetchBase } from './github/transport.ts'
import { WikiSource } from './wiki/kb-tasks.ts'
import { resolveProjectPath } from './wiki/layout.ts'
import { Migration } from './wiki/migration.ts'
import { compileRepositoryWiki } from './wiki/compiler.ts'
import { WikiSnapshots } from './wiki/snapshots.ts'
import { createWikiReader } from './wiki/read-tool.ts'
import { commitImplementation } from './host-commit.ts'
import { EvaluationStore } from './evaluation/store.ts'
import { EvaluationAdmission } from './evaluation/admission.ts'
import { createJudge } from './evaluation/judge.ts'
import { createTaskEvidenceTools } from './evaluation/evidence-tools.ts'
import {
  compileWikiPage,
  KnowledgeResult,
  knowledgeSummary,
} from './wiki/compile.ts'
import {
  recordRetrieval,
  buildDisclosureSnapshot,
} from './evaluation/retrieval.ts'
import { startImport } from './wiki/init.ts'
import { createConflictEvaluator } from './evaluation/conflicts.ts'

const Plan = z.object({
  kind: z.enum(['planned', 'clarification']),
  scope: z.string(),
  subtasks: z.array(z.string()),
  acceptance: z.array(z.string()),
  questions: z.array(z.string()),
})
const planSchema: ObjectJsonSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['planned', 'clarification'] },
    scope: { type: 'string' },
    subtasks: { type: 'array', items: { type: 'string' } },
    acceptance: { type: 'array', items: { type: 'string' } },
    questions: { type: 'array', items: { type: 'string' } },
  },
  required: ['kind', 'scope', 'subtasks', 'acceptance', 'questions'],
  additionalProperties: false,
}
const completedSchema: ObjectJsonSchema = {
  type: 'object',
  properties: { summary: { type: 'string' } },
  required: ['summary'],
  additionalProperties: false,
}
const Worktree = z.object({
  path: z.string(),
  branch: z.string(),
  baseCommit: z.string(),
  repositoryRoot: z.string(),
})
export function createStages(
  ctx: Context,
  config: Config,
  store: SqliteStore,
  api: GitHubApi,
  wiki: Wiki,
  index: WikiIndex,
  token: () => Promise<string>,
): Stages {
  const port = commandPort(ctx)
  function branchName(task: Task) {
    const revision = task.evidence.checkoutRevision
    return (
      'lylflow/' +
      task.id.slice(0, 24) +
      (revision === undefined
        ? ''
        : '-r' + z.number().int().positive().parse(revision))
    )
  }
  function repo(task: Task) {
    const result = config.repositories.find(
      (repo) => repo.repoId === task.target.repoId,
    )
    if (!result)
      throw new LylflowError(
        'CONFIG',
        'Task delivery repository is no longer configured',
      )
    return result
  }
  function checkpoint(task: Task, evidence: Record<string, unknown>) {
    const updated = { ...task.evidence, ...evidence }
    store.save({ ...task, evidence: updated }, task.revision)
    task.evidence = updated
  }
  async function parent(task: Task, signal: AbortSignal) {
    const defaults = ctx.get('agentDefaultModel')
    if (!defaults)
      throw new LylflowError(
        'AGENT_MODEL',
        'Configure the DSH default model before starting Lylflow tasks',
      )
    const handle = await ctx.agents.create({
      agentOptions: defaults.currentSelection(),
      sessionId: SessionId(randomUUID()),
      meta: { cwd: repo(task).localPath, agentPreset: config.agentPreset },
      setup: async (agentCtx) => {
        await ctx.get('agentPresets')!.mount(agentCtx, config.agentPreset)
      },
      signal,
    })
    setSandboxMode(handle.agent.session, 'workspace-write')
    return handle
  }
  async function gitFor(task: Task) {
    return new Git(port, repo(task).localPath, repo(task).checks)
  }
  async function child(
    task: Task,
    phase: 'planning' | 'implementing',
    prompt: string,
    signal: AbortSignal,
  ) {
    if (wiki.catalog) await wiki.catalog.writable(task.target.repoId)
    const handle = await parent(task, signal)
    try {
      let worktree
      if (task.evidence.worktree) {
        worktree = Worktree.parse(task.evidence.worktree)
        const exists = await stat(worktree.path).then(
          () => true,
          (error) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
            throw error
          },
        )
        if (exists) {
          const existingGit = new Git(port, worktree.path, repo(task).checks)
          const sourceGit = await gitFor(task)
          const directory = await existingGit.run(
            ['rev-parse', '--show-toplevel'],
            signal,
          )
          const branch = await existingGit.run(
            ['symbolic-ref', '--short', 'HEAD'],
            signal,
          )
          const common = await existingGit.run(
            ['rev-parse', '--path-format=absolute', '--git-common-dir'],
            signal,
          )
          const expectedCommon = await sourceGit.run(
            ['rev-parse', '--path-format=absolute', '--git-common-dir'],
            signal,
          )
          if (
            (await realpath(directory)) !== (await realpath(worktree.path)) ||
            branch !== worktree.branch ||
            (await realpath(common)) !== (await realpath(expectedCommon))
          )
            throw new LylflowError(
              'WORKTREE_IDENTITY',
              'Existing checkout does not match its recorded repository and branch',
            )
          await existingGit.run(
            ['merge-base', '--is-ancestor', worktree.baseCommit, 'HEAD'],
            signal,
          )
        } else await ctx.worktrees.restore(handle.agent, worktree, signal)
        if (
          !(await new Git(port, worktree.path, repo(task).checks).clean(signal))
        )
          throw new LylflowError(
            'WORKTREE_DIRTY',
            'Interrupted checkout has changes; inspect before retry',
          )
      } else {
        const git = await gitFor(task)
        let base: string
        if (typeof task.evidence.baseSha === 'string') {
          base = task.evidence.baseSha
          try {
            await git.run(['cat-file', '-e', base + '^{commit}'], signal)
          } catch (error) {
            signal.throwIfAborted()
            await fetchBase(
              port,
              config,
              repo(task),
              task.id,
              token,
              signal,
              base,
            )
          }
        } else {
          base = await fetchBase(
            port,
            config,
            repo(task),
            task.id,
            token,
            signal,
          )
          checkpoint(task, { baseSha: base })
        }
        worktree = await ctx.worktrees.create(
          handle.agent,
          { name: branchName(task), from: base },
          signal,
        )
        checkpoint(task, { worktree })
        task.evidence.worktree = worktree
      }
      let disclosure
      let wikiInput = ''
      const progressive = !!repo(task).knowledgeManifest
      if (progressive) {
        const snapshots = new WikiSnapshots(wiki, config.wikiDisclosure)
        let snapshot =
          typeof task.evidence.wikiSnapshotId === 'string'
            ? snapshots.get(task.evidence.wikiSnapshotId)
            : snapshots.active(task.target.repoId)
        if (!snapshot && typeof task.evidence.wikiSnapshotId === 'string')
          throw new LylflowError(
            'WIKI_SNAPSHOT_STALE',
            'Pinned task snapshot is unavailable',
          )
        if (!snapshot) {
          await startImport(store, task.target.repoId, repo(task))
          wikiInput =
            'No admitted Wiki snapshot is available yet; inspect the task code baseline directly.'
        } else {
          snapshots.retain(snapshot.snapshotId, task.id)
          if (!task.evidence.wikiSnapshotId)
            checkpoint(task, { wikiSnapshotId: snapshot.snapshotId })
          disclosure = createWikiReader(
            snapshots,
            snapshot,
            config.wikiDisclosure,
            worktree.baseCommit,
            store.get(
              'wiki-disclosure-usage',
              task.id,
              z.object({
                reads: z.number().int().nonnegative(),
                bytes: z.number().int().nonnegative(),
              }),
            ) ?? { reads: 0, bytes: 0 },
            (usage) => store.put('wiki-disclosure-usage', task.id, usage),
            (request, result) => {
              captureRetrieval(task, phase, () =>
                buildDisclosureSnapshot(
                  task.target.repoId,
                  worktree.baseCommit,
                  request,
                  result,
                  snapshot.pages.find((page) => page.pageId === result.pageId)!
                    .digest,
                ),
              )
            },
          )
          wikiInput = JSON.stringify(
            await disclosure.read(
              {
                pageId:
                  'projects/repo-' +
                  task.target.repoId +
                  '/concepts/project-overview',
                lineCount: 10000,
              },
              true,
            ),
          )
        }
      }
      const changePrefix = 'projects/repo-' + task.target.repoId + '/changes/'
      if (
        !progressive ||
        (wiki.admission &&
          store
            .page(
              'vectors:' + task.target.repoId,
              changePrefix,
              1,
              store.maxRecordBytes,
            )[0]
            ?.id.startsWith(changePrefix))
      ) {
        const retrieved = await index.searchWithSnapshot(
          task.target.repoId,
          task.input.title + '\n' + task.input.body,
          signal,
          {
            baselineSha: worktree.baseCommit,
            purpose: 'requirement',
            admittedChanges: progressive ? wiki.admission : undefined,
          },
        )
        if (progressive) {
          if (retrieved.pages.length)
            wikiInput +=
              '\nReviewed merge history (verify against the task baseline):\n' +
              JSON.stringify(retrieved.pages)
        } else wikiInput = JSON.stringify(retrieved.pages)
        captureRetrieval(task, phase, () => retrieved.snapshot)
      }
      const result = await runChild(
        ctx,
        handle.agent,
        worktree.path,
        phase,
        prompt +
          '\nWiki overview (use lylflow_wiki_read for linked modules and evidence)\n' +
          wikiInput,
        phase === 'planning' ? planSchema : completedSchema,
        config,
        repo(task).checks,
        signal,
        phase === 'implementing'
          ? await new Git(port, worktree.path, repo(task).checks).run(
              ['rev-parse', '--path-format=absolute', '--git-common-dir'],
              signal,
            )
          : undefined,
        (childId) =>
          store.put('task-sessions', childId, {
            taskId: task.id,
            parentId: handle.agent.id,
            phase,
          }),
        disclosure,
        {
          repoId: task.target.repoId,
          taskId: task.id,
          attemptId: wikiAttempt(task, phase),
          phase,
          store: evaluations,
        },
      )
      return { result, worktree }
    } finally {
      await handle.dispose()
    }
  }
  const evaluations =
    wiki.admission?.store ?? new EvaluationStore(store, config.evaluation)
  wiki.admission ??= new EvaluationAdmission(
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
        config,
        store: evaluations,
        commandPort: port,
      })
    },
  )
  function judge(task: Task) {
    return createJudge(ctx, config, repo(task).localPath)
  }
  async function writePage(
    task: Task,
    source: string,
    body: string,
    path: string,
    signal: AbortSignal,
  ) {
    const result = await compileWikiPage(
      { task, source, body, path },
      compilationDeps(task),
      signal,
    )
    updateKnowledgeSummary(task)
    return result.outcome === 'rejected' ? undefined : result.pageId
  }
  function compilationDeps(task: Task): Parameters<typeof compileWikiPage>[1] {
    return {
      wiki,
      index: repo(task).knowledgeManifest
        ? new WikiIndex(
            store,
            { read: (id) => wiki.read(id, true) },
            index.provider,
            index.limits,
          )
        : index,
      evaluations,
      judge: judge(task),
      commandPort: port,
      config,
      async compile(prompt, compileSignal) {
        const handle = await parent(task, compileSignal)
        try {
          return z.object({ summary: z.string() }).parse(
            await runChild(
              ctx,
              handle.agent,
              repo(task).localPath,
              'planning',
              prompt,
              completedSchema,
              config,
              repo(task).checks,
              compileSignal,
              undefined,
              (childId) =>
                store.put('task-sessions', childId, {
                  taskId: task.id,
                  parentId: handle.agent.id,
                  phase: 'wiki',
                }),
              undefined,
              {
                repoId: task.target.repoId,
                taskId: task.id,
                attemptId: wikiAttempt(task, 'wiki'),
                phase: 'wiki',
                store: evaluations,
              },
            ),
          ).summary
        } finally {
          await handle.dispose()
        }
      },
      async readSource() {
        throw new LylflowError(
          'EVALUATION_SOURCE',
          'Source is absent from the fixed compilation input',
        )
      },
    }
  }
  function updateKnowledgeSummary(task: Task) {
    function* results() {
      let cursor = ''
      for (;;) {
        const rows = store.page(
          'evaluation-results:' + task.target.repoId + ':' + task.id,
          cursor,
          config.limits.pageRows,
          config.limits.pageBytes,
        )
        if (!rows.length) return
        for (const row of rows) {
          cursor = row.id
          yield KnowledgeResult.parse(row.value)
        }
      }
    }
    checkpoint(task, { knowledgeSummary: knowledgeSummary(results()) })
  }
  function wikiAttempt(task: Task, phase: string) {
    const key = task.id + ':' + phase + ':' + task.attempts
    let id = store.get('execution-attempts', key, z.string())
    if (!id) {
      id = randomUUID()
      store.put('execution-attempts', key, id)
    }
    return id
  }
  function captureRetrieval(
    task: Task,
    phase: 'planning' | 'implementing',
    snapshot: () => import('./evaluation/retrieval.ts').RetrievalSnapshot,
  ) {
    try {
      recordRetrieval(
        evaluations,
        {
          repoId: task.target.repoId,
          taskId: task.id,
          attemptId: wikiAttempt(task, phase),
          phase,
        },
        snapshot(),
      )
    } catch (error) {
      store.put('evaluation-retrieval-gaps', task.id, {
        status: 'partial',
        reason:
          'Actual retrieval capture exceeded its budget or could not be persisted',
      })
      ctx.logger.warn(
        'Lylflow retrieval capture is incomplete',
        error instanceof LylflowError ? error.code : 'EVALUATION_CAPTURE',
      )
    }
  }

  return {
    async planning(task, signal) {
      await archive(
        config.wikiRoot,
        task.target.repoId,
        'requirements/' +
          task.id +
          '/' +
          digest(
            config.github.triggerMode === 'webhook'
              ? JSON.stringify([
                  task.input.revision,
                  task.input.title,
                  task.input.body,
                ])
              : task.input.revision,
          ) +
          '.json',
        JSON.stringify(task.input),
      )
      const { result } = await child(
        task,
        'planning',
        JSON.stringify(task.input),
        signal,
      )
      const plan = Plan.parse(result)
      return plan.kind === 'clarification'
        ? { kind: 'blocked', error: plan.questions.join('\n') }
        : { kind: 'advance', evidence: { plan } }
    },
    async implementing(task, signal) {
      const { worktree } = await child(
        task,
        'implementing',
        'Implement the following plan. Edit the assigned files and return a summary. The Host records the candidate commit and independently runs the configured checks after you finish. Do not run git add or git commit, change Git permissions, or investigate the Harness implementation.\n' +
          JSON.stringify(task.evidence.plan) +
          '\nPrevious check failure\n' +
          (task.error ?? ''),
        signal,
      )
      await commitImplementation(
        port,
        worktree.path,
        worktree.repositoryRoot,
        worktree.branch,
        config.dataRoot,
        repo(task).checks,
        'Implement requirement ' + task.input.externalRequirementId,
        signal,
      )
      const git = new Git(port, worktree.path, repo(task).checks)
      if (!(await git.clean(signal)))
        return {
          kind: 'blocked',
          error: 'Implementation left uncommitted tracked changes',
        }
      const commit = await git.run(['rev-parse', 'HEAD'], signal)
      return { kind: 'advance', evidence: { commit, worktree } }
    },
    async verifying(task, signal) {
      const tree = Worktree.parse(task.evidence.worktree)
      const commit = z.string().parse(task.evidence.commit)
      const git = new Git(port, tree.path, repo(task).checks)
      if (
        !(await git.clean(signal)) ||
        (await git.run(['rev-parse', 'HEAD'], signal)) !== commit
      )
        return { kind: 'blocked', error: 'Candidate checkout changed' }
      try {
        return await verifyCandidate(
          port,
          tree.path,
          commit,
          repo(task).checks,
          signal,
        )
      } catch (error) {
        if (
          error instanceof LylflowError &&
          error.code === 'LYLFLOW_PROCESS_RETAINED'
        )
          checkpoint(task, { quarantined: true })
        throw error
      }
    },
    async publishing(task, signal) {
      const commit = z.string().parse(task.evidence.commit)
      if (
        !verificationAllowsPublish(
          task.evidence.verification,
          commit,
          repo(task).checks,
        )
      )
        return {
          kind: 'blocked',
          error: 'No current Host verification for candidate',
        }
      const head = branchName(task)
      const intent = {
        taskId: task.id,
        repoId: task.target.repoId,
        branch: task.target.branch,
        head,
        commit,
        verifiedHeadSha: commit,
        profileDigest: profileDigest(repo(task).checks),
      }
      store.put('branch-intents', task.target.repoId + '/' + head, intent)
      const pr = await publishDraft(
        api,
        async () => {
          if (
            config.github.triggerMode === 'webhook' &&
            config.github.sourceIds.includes(task.target.sourceId)
          ) {
            const current = await eligibleIssue(
              api,
              task.target,
              task.input.externalRequirementId,
              config.webhook.label,
              signal,
              task.input.deliveryKey,
            )
            if (
              !current ||
              current.title !== task.input.title ||
              current.body !== task.input.body
            )
              throw new LylflowError(
                'ISSUE_CHANGED',
                'Issue is no longer eligible or its content changed. Review the requirement.',
              )
          }
          signal.throwIfAborted()
          return pushCandidate(
            port,
            config,
            repo(task),
            commit,
            head,
            token,
            signal,
          )
        },
        {
          ...task.target,
          head,
          verifiedHeadSha: commit,
          title: task.input.title,
          body: 'Implements ' + task.input.sourceUrl,
        },
        signal,
      )
      return { kind: 'advance', evidence: { prNumber: pr.number, head } }
    },
    async awaiting_merge(task, signal) {
      const prNumber = z.number().parse(task.evidence.prNumber)
      const pr = verifyPull(
        await api.request(
          '/repos/' + task.target.repository + '/pulls/' + prNumber,
          signal,
        ),
        {
          ...task.target,
          head: z.string().parse(task.evidence.head),
          verifiedHeadSha: z.string().parse(task.evidence.commit),
          prNumber,
        },
      )
      if (pr.state !== 'closed') return { kind: 'waiting' }
      if (!pr.merged) return { kind: 'cancelled' }
      const merge = z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .parse(pr.merge_commit_sha)
      const files = await readMergeEvidence(
        api,
        task.target.repository,
        prNumber,
        merge,
        z.number().int().nonnegative().parse(pr.changed_files),
        config.limits.contextBytes,
        signal,
      )
      if (
        !verificationAllowsPublish(
          task.evidence.verification,
          z.string().parse(task.evidence.commit),
          repo(task).checks,
        )
      )
        return {
          kind: 'blocked',
          error:
            'Missing independent candidate verification. Revalidate the recorded commit.',
        }
      const evidence = {
        prNumber,
        merge,
        files,
        verifiedHeadSha: task.evidence.commit,
        verification: task.evidence.verification,
      }
      await archive(
        config.wikiRoot,
        task.target.repoId,
        'merges/' + prNumber + '/' + merge + '/evidence.json',
        JSON.stringify(evidence),
      )
      if (config.github.triggerMode !== 'webhook')
        store.delete('merges', task.id)
      return { kind: 'advance', evidence }
    },
    async writing_wiki(task, signal) {
      if (wiki.catalog)
        await wiki.catalog.writable(task.target.repoId).catch((error) => {
          if (!task.evidence.wikiMigration) throw error
        })
      if (task.evidence.evaluatedResolution) {
        const resolved = await createConflictEvaluator(
          compilationDeps(task),
        ).resumeEvaluatedResolution(task, signal)
        updateKnowledgeSummary(task)
        if (task.evidence.wikiSource) {
          return {
            kind: 'advance',
            evidence: { pages: resolved.written ? [resolved.pageId] : [] },
          }
        }
      }
      if (task.evidence.wikiMigration) {
        if (!wiki.catalog)
          throw new LylflowError('MIGRATION', 'Project catalog is unavailable')
        const result = await new Migration(
          wiki.catalog,
          store,
          config.wikiLimits.scanFilesPerBatch,
          config.wikiLimits.scanBytesPerBatch,
        ).apply(z.string().parse(task.evidence.wikiMigration), signal)
        return result.state === 'completed'
          ? { kind: 'advance', evidence: { pages: [] } }
          : { kind: 'waiting' }
      }
      if (task.evidence.wikiSource) {
        if (task.evidence.wikiResolution) {
          const resolution = z
            .object({
              id: z.string(),
              digest: z.string(),
              generation: z.number(),
            })
            .parse(task.evidence.wikiResolution)
          if (
            !resolution.id.startsWith(
              'projects/repo-' + task.target.repoId + '/',
            )
          )
            throw new LylflowError(
              'PROJECT',
              'Conflict decision belongs to another project',
            )
          const current = await wiki.read(resolution.id)
          if (
            current?.digest !== resolution.digest ||
            store.get('wiki-generations', resolution.id, z.number()) !==
              resolution.generation
          )
            return {
              kind: 'blocked',
              error:
                'Accepted page changed before knowledge indexing. Review the current revision.',
            }
          return { kind: 'advance', evidence: { pages: [resolution.id] } }
        }
        const source = WikiSource.parse(task.evidence.wikiSource)
        if (!wiki.catalog)
          throw new LylflowError('PROJECT', 'Project catalog is unavailable')
        const layout = await wiki.catalog.writable(task.target.repoId)
        const path = await resolveProjectPath(layout, 'raw', source.rawPath)
        const file = await open(path, 'r')
        let text: string
        try {
          const buffer = Buffer.alloc(config.limits.wikiBytes + 1)
          const result = await file.read(buffer, 0, buffer.length, 0)
          if (result.bytesRead > config.limits.wikiBytes)
            throw new LylflowError(
              'LIMIT',
              'Wiki source exceeds the compilation limit',
            )
          text = new TextDecoder('utf-8', { fatal: true }).decode(
            buffer.subarray(0, result.bytesRead),
          )
        } finally {
          await file.close()
        }
        if (digest(text) !== source.sourceDigest)
          throw new LylflowError('SOURCE_CONFLICT', 'Archived source changed')
        let relative = 'sources/' + source.sourceDigest
        if (source.kind === 'feedback') {
          if (
            !source.pageId?.startsWith(
              'projects/repo-' + task.target.repoId + '/',
            )
          )
            throw new LylflowError(
              'PROJECT',
              'Feedback page belongs to another project',
            )
          const current = await wiki.read(source.pageId)
          if (!current || current.digest !== source.expectedDigest)
            return {
              kind: 'blocked',
              error:
                'Feedback page revision changed. Review the feedback against its current content.',
            }
          const evidence = store.get(
            'page-evidence',
            source.pageId,
            z.record(z.string(), z.unknown()),
          )
          if (!evidence)
            return {
              kind: 'blocked',
              error: 'Feedback requires a page with recorded source evidence',
            }
          relative = source.pageId.split('/').slice(2).join('/')
          text = JSON.stringify({ current, feedback: text, evidence })
        }
        const id = await writePage(
          task,
          'raw/' + source.rawPath,
          text,
          relative,
          signal,
        )
        return { kind: 'advance', evidence: { pages: id ? [id] : [] } }
      }
      const git = await gitFor(task)
      // Imports and background refresh own the manifest. A merged requirement
      // also needs its own change page even when none of its files are listed.
      if (
        repo(task).knowledgeManifest &&
        (!task.evidence.merge || task.evidence.importCommit)
      ) {
        const commit =
          typeof task.evidence.importCommit === 'string'
            ? task.evidence.importCommit
            : await fetchBase(port, config, repo(task), task.id, token, signal)
        checkpoint(task, { importCommit: commit })
        const snapshot = await compileRepositoryWiki(
          git,
          task.target.repoId,
          repo(task).knowledgeManifest!,
          commit,
          wiki,
          config.wikiDisclosure,
          signal,
          {
            task,
            config,
            wiki,
            index,
            evaluations,
            judge: judge(task),
            commandPort: port,
          },
        )
        const published = {
          importCommit: commit,
          wikiSnapshotId: snapshot.snapshotId,
          pages: [],
          sourceCommit: snapshot.sourceCommit,
        }
        if (!task.evidence.merge)
          return { kind: 'advance', evidence: published }
        // Finish an older in-flight snapshot before resuming merge admission.
        checkpoint(task, published)
      }
      if (task.evidence.wikiInit) {
        await projectRules(
          config.wikiRoot,
          task.target.repoId,
          config.limits.contextBytes,
        )
        const commit =
          typeof task.evidence.importCommit === 'string'
            ? task.evidence.importCommit
            : await fetchBase(port, config, repo(task), task.id, token, signal)
        checkpoint(task, { importCommit: commit })
        const pages = z.array(z.string()).parse(task.evidence.pages ?? [])
        const progress = z
          .object({
            documents: z.array(z.string()),
            commit: z.string(),
            nextIndex: z.number().int().nonnegative(),
          })
          .parse(
            task.evidence.importProgress ?? {
              documents: [...repo(task).documents],
              commit,
              nextIndex: 0,
            },
          )
        checkpoint(task, { importProgress: progress })
        for (const path of progress.documents.slice(progress.nextIndex)) {
          signal.throwIfAborted()
          if (
            path.startsWith('/') ||
            path.split(/[\\/]/).includes('..') ||
            !path.endsWith('.md')
          )
            throw new LylflowError(
              'DOCUMENT_PATH',
              'Invalid configured Markdown path',
            )
          const body = await git.raw(['show', commit + ':' + path], signal)
          await archive(
            config.wikiRoot,
            task.target.repoId,
            'repository/' + commit + '/' + path,
            body,
          )
          const acceptedPage = await writePage(
            task,
            commit + ':' + path,
            body,
            'sources/' + digest(path),
            signal,
          )
          if (acceptedPage) {
            pages.push(acceptedPage)
            await index.index(task.target.repoId, acceptedPage, signal)
          }
          progress.nextIndex++
          checkpoint(task, {
            importCommit: commit,
            pages: [...pages],
            importProgress: progress,
          })
        }
        return { kind: 'advance', evidence: { importCommit: commit, pages } }
      }
      const body = JSON.stringify({
        requirement: task.input,
        merge: task.evidence.merge,
        files: task.evidence.files,
      })
      const id = await writePage(
        task,
        String(task.evidence.merge),
        body,
        'changes/' + task.id,
        signal,
      )
      return { kind: 'advance', evidence: { pages: id ? [id] : [] } }
    },
    async indexing(task, signal) {
      signal.throwIfAborted()
      for (const id of z.array(z.string()).parse(task.evidence.pages)) {
        if (store.get('wiki-index', id, z.unknown())) return { kind: 'waiting' }
        const page = await wiki.read(id)
        const vector = store.get(
          'vectors:' + task.target.repoId,
          id,
          z.object({
            digest: z.string(),
            model: z.string(),
            generation: z.number().default(0),
          }),
        )
        const metadata = store.get(
          'pages:' + task.target.repoId,
          id,
          z.object({ generation: z.number().default(0) }),
        )
        if (
          !page ||
          !vector ||
          vector.digest !== page.digest ||
          vector.model !== config.embedding.model ||
          vector.generation !== metadata?.generation
        )
          return { kind: 'waiting' }
      }
      return { kind: 'advance' }
    },
  }
}
