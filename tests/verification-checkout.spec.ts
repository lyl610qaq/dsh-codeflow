import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createLoopHost } from './fixtures/requirement-loop-host.mjs'
import { ConfigSchema } from '../src/config.ts'
import { createStages } from '../src/stages.ts'
import { createRunner } from '../src/runner.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { runRepositoryChecks } from '../src/verify.ts'
import { commandPort } from '../src/subprocess.ts'
import example from '../config.example.json'

test('untracked build inputs and failing unit tests both prevent a PR before independent verification passes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-clean-check-'))
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  }
  git('init', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  await writeFile(join(root, 'entry.cjs'), 'require("./helper.cjs")\n')
  git('add', 'entry.cjs')
  git('commit', '-m', 'Initial code')
  git('clone', '--bare', root, join(root, 'remote.git'))
  await writeFile(join(root, 'helper.cjs'), 'module.exports = 1\n')
  const { ctx } = await createLoopHost(join(root, 'runtime'), async () => {
    throw Error('No model call expected')
  })
  const store = new SqliteStore(':memory:')
  const config = ConfigSchema.parse({
    ...example,
    dataRoot: join(root, 'data'),
    wikiRoot: join(root, 'wiki'),
    repositories: [
      {
        ...example.repositories[0],
        repoId: '44',
        localPath: root,
        gitRemote: join(root, 'remote.git'),
        checks: {
          ...example.repositories[0]!.checks,
          compile: [process.execPath, 'entry.cjs'],
          unit: [process.execPath, '-e', 'process.exit(0)'],
        },
      },
    ],
  })
  let posts = 0
  let pull: unknown
  const api = {
    async request(path: string, _signal: AbortSignal, method = 'GET') {
      if (method === 'POST') {
        posts++
        pull = {
          number: posts,
          state: 'open',
          head: {
            ref: 'lylflow/task',
            repo: { id: 44 },
            sha: git('rev-parse', 'HEAD'),
          },
          base: { ref: 'main', repo: { id: 44 } },
        }
        return pull
      }
      return path.includes('?') ? [] : pull
    },
  }
  const repo = config.repositories[0]!
  const task = {
    id: 'task',
    target: repo,
    input: {
      sourceProjectId: repo.projectId,
      externalRequirementId: '1',
      revision: '1',
      deliveryKey: 'one',
      title: 'Feature',
      body: '',
      sourceUrl: 'https://example.invalid/1',
    },
    state: 'verifying' as const,
    revision: 0,
    attempts: 0,
    nextAt: 0,
    evidence: {
      commit: git('rev-parse', 'HEAD'),
      worktree: {
        path: root,
        branch: 'main',
        baseCommit: git('rev-parse', 'HEAD'),
        repositoryRoot: root,
      },
    },
  }
  store.save(task)
  const runner = createRunner(
    store,
    createStages(
      ctx,
      config,
      store,
      api as never,
      {} as never,
      {} as never,
      async () => 'fixture',
    ),
    { maxStages: 1, pollMs: 60000, repairLimit: 0 },
  )
  try {
    expect(
      (
        await runRepositoryChecks(
          commandPort(ctx),
          root,
          repo.checks,
          new AbortController().signal,
        )
      ).compile.status,
    ).toBe('passed')
    runner.wake()
    await runner.idle()
    expect(store.task('task')!.state).toBe('blocked')
    expect(posts).toBe(0)
    git('add', 'helper.cjs')
    git('commit', '-m', 'Include required source')
    const blocked = store.task('task')!
    store.save(
      {
        ...blocked,
        evidence: { ...blocked.evidence, commit: git('rev-parse', 'HEAD') },
        revision: blocked.revision + 1,
      },
      blocked.revision,
    )
    repo.checks.unit = [process.execPath, '-e', 'process.exit(2)']
    runner.retry('task')
    await runner.idle()
    expect(store.task('task')!.state).toBe('blocked')
    expect(posts).toBe(0)
    repo.checks.unit = [process.execPath, '-e', 'process.exit(0)']
    runner.retry('task')
    await runner.idle()
    expect(store.task('task')!.state).toBe('awaiting_merge')
    expect(posts).toBe(1)
  } finally {
    await runner.close()
    store.close()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 60000)
