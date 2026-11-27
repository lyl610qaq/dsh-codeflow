/** Host stages pin commits, verify independently, and checkpoint external effects. */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import '@deepseek-ai/dsh-experimental-worktree'
import { randomUUID } from 'node:crypto'
import { stat, realpath } from 'node:fs/promises'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type { Config } from './config.ts'
import type { Task } from './store.ts'
import type { SqliteStore } from './sqlite-store.ts'
import type { Stages } from './runner.ts'
import type { GitHubApi } from './github/api.ts'
import { verifyPull, publishDraft } from './github/delivery.ts'
import { Git } from './git.ts'
import { commandPort } from './subprocess.ts'
import { runChild } from './dsh-agents.ts'
import {
  profileDigest,
  runRepositoryChecks,
  verificationAllowsPublish,
} from './verify.ts'
import { LylflowError } from './error.ts'
import type { Wiki } from './wiki/eli.ts'
import type { WikiIndex } from './wiki/vector-index.ts'
import { archive, projectRules } from './wiki/project.ts'
import { digest } from './ids.ts'
import { readMergeEvidence } from './github/merge-evidence.ts'
import { pushCandidate } from './github/transport.ts'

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
    const handle = await ctx.agents.create({
      sessionId: SessionId(randomUUID()),
      meta: { cwd: repo(task).localPath, agentPreset: config.agentPreset },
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
        const base = await git.run(
          ['rev-parse', task.target.branch + '^{commit}'],
          signal,
        )
        worktree = await ctx.worktrees.create(
          handle.agent,
          { name: 'lylflow/' + task.id.slice(0, 24), from: base },
          signal,
        )
        checkpoint(task, { worktree })
        task.evidence.worktree = worktree
      }
      const excerpts = await index.search(
        task.target.repoId,
        task.input.title + '\n' + task.input.body,
        signal,
      )
      const result = await runChild(
        ctx,
        handle.agent,
        worktree.path,
        phase,
        prompt + '\nWiki\n' + JSON.stringify(excerpts),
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
      )
      return { result, worktree }
    } finally {
      await handle.dispose()
    }
  }
  async function writePage(
    task: Task,
    source: string,
    body: string,
    path: string,
    signal: AbortSignal,
  ) {
    const rules = await projectRules(config.dataRoot, task.target.repoId)
    await archive(
      config.dataRoot,
      task.target.repoId,
      'rules/' + digest(rules) + '.md',
      rules,
    )
    const id = 'projects/repo-' + task.target.repoId + '/' + path
    const inputDigest = digest(JSON.stringify([source, body, rules]))
    const cache = store.get(
      'compilations',
      id,
      z.object({
        inputDigest: z.string(),
        summary: z.string(),
        expected: z.string().optional(),
        written: z.string().optional(),
      }),
    )
    if (cache?.inputDigest === inputDigest && cache.written) {
      const current = await wiki.read(id)
      if (current?.digest === cache.written) return id
      throw new LylflowError(
        'WIKI_CONFLICT',
        'Imported page was edited; preserve it before retry',
      )
    }
    let candidate = cache?.inputDigest === inputDigest ? cache : undefined
    if (!candidate) {
      const expected = store.get('managed-pages', id, z.string())
      const handle = await parent(task, signal)
      try {
        const result = z.object({ summary: z.string() }).parse(
          await runChild(
            ctx,
            handle.agent,
            repo(task).localPath,
            'planning',
            'Compile a Wiki page using these rules. Include Markdown headings and source citations, and use project-local links.\n' +
              rules +
              '\nSource ' +
              source +
              '\n' +
              body,
            completedSchema,
            config,
            repo(task).checks,
            signal,
            undefined,
            (childId) =>
              store.put('task-sessions', childId, {
                taskId: task.id,
                parentId: handle.agent.id,
                phase: 'wiki',
              }),
          ),
        )
        candidate = { inputDigest, summary: result.summary, expected }
        store.put('compilations', id, candidate)
      } finally {
        await handle.dispose()
      }
    }
    const result = await wiki.writeIfRevision(
      id,
      candidate.expected,
      task.input.title,
      candidate.summary + '\n\nSource ' + source,
    )
    if (result.kind === 'conflict')
      throw new LylflowError(
        'WIKI_CONFLICT',
        'Page conflict candidate ' + result.candidateId,
      )
    store.transaction(() => {
      store.put('managed-pages', id, result.digest)
      store.put('compilations', id, { ...candidate, written: result.digest })
    })
    return id
  }

  return {
    async planning(task, signal) {
      await archive(
        config.dataRoot,
        task.target.repoId,
        'requirements/' + task.id + '/' + digest(task.input.revision) + '.json',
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
        'Implement and commit the following plan. Use the repository tools and configured checks.\n' +
          JSON.stringify(task.evidence.plan) +
          '\nPrevious check failure\n' +
          (task.error ?? ''),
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
      let checks
      try {
        checks = await runRepositoryChecks(
          port,
          tree.path,
          repo(task).checks,
          signal,
        )
      } catch (error) {
        checkpoint(task, { quarantined: true })
        throw error
      }
      if ((await git.run(['rev-parse', 'HEAD'], signal)) !== commit)
        return { kind: 'blocked', error: 'Checks changed candidate HEAD' }
      if (!(await git.clean(signal)))
        return { kind: 'blocked', error: 'Checks modified tracked files' }
      if (checks.compile.status !== 'passed' || checks.unit.status !== 'passed')
        return { kind: 'blocked', error: JSON.stringify(checks) }
      return {
        kind: 'advance',
        evidence: {
          verification: {
            ...checks,
            commit,
            profileDigest: profileDigest(repo(task).checks),
          },
        },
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
      const head = 'lylflow/' + task.id.slice(0, 24)
      const intent = {
        taskId: task.id,
        repoId: task.target.repoId,
        branch: task.target.branch,
        head,
        commit,
      }
      store.put('branch-intents', task.target.repoId + '/' + head, intent)
      const pr = await publishDraft(
        api,
        () =>
          pushCandidate(port, config, repo(task), commit, head, token, signal),
        {
          ...task.target,
          head,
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
        { ...task.target, head: z.string().parse(task.evidence.head) },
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
      const evidence = { prNumber, merge, files }
      await archive(
        config.dataRoot,
        task.target.repoId,
        'merges/' + prNumber + '/' + merge + '/evidence.json',
        JSON.stringify(evidence),
      )
      store.delete('merges', task.id)
      return { kind: 'advance', evidence }
    },
    async writing_wiki(task, signal) {
      const git = await gitFor(task)
      if (task.evidence.wikiInit) {
        const commit =
          typeof task.evidence.importCommit === 'string'
            ? task.evidence.importCommit
            : await git.run(
                ['rev-parse', task.target.branch + '^{commit}'],
                signal,
              )
        checkpoint(task, { importCommit: commit })
        const pages = z.array(z.string()).parse(task.evidence.pages ?? [])
        for (const path of repo(task).documents.slice(pages.length)) {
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
            config.dataRoot,
            task.target.repoId,
            'repository/' + commit + '/' + path,
            body,
          )
          pages.push(
            await writePage(
              task,
              commit + ':' + path,
              body,
              'sources/' + digest(path),
              signal,
            ),
          )
          checkpoint(task, { importCommit: commit, pages: [...pages] })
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
      return { kind: 'advance', evidence: { pages: [id] } }
    },
    async indexing(task, signal) {
      for (const id of z.array(z.string()).parse(task.evidence.pages))
        if (!(await index.index(task.target.repoId, id, signal)))
          return { kind: 'waiting' }
      return { kind: 'advance' }
    },
  }
}
