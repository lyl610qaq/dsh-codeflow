import { Context } from '@deepseek-ai/cordis'
import Local from '@deepseek-ai/dsh-subprocess-local'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { test, expect } from 'vitest'
import { createStages } from '../src/stages.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
test('a clean checkout at a different HEAD after compilation cannot authorize publication', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-candidate-'))
  const ctx = new Context()
  const store = new SqliteStore(':memory:')
  ctx.provide('sandbox', {
    async confine(argv: readonly string[]) {
      return { argv: [...argv] }
    },
  } as never)
  await ctx.plugin(Local)
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  }
  try {
    git('init', '-b', 'main')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    await writeFile(join(root, 'file.txt'), 'before')
    git('add', 'file.txt')
    git('commit', '-m', 'initial')
    const commit = git('rev-parse', 'HEAD')
    const script =
      'const fs=require("node:fs"),cp=require("node:child_process");fs.writeFileSync("file.txt","after");cp.execFileSync("git",["add","file.txt"]);cp.execFileSync("git",["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-m","changed"])'
    const config = ConfigSchema.parse({
      ...example,
      dataRoot: root,
      wikiRoot: join(root, 'wiki'),
      repositories: [
        {
          ...example.repositories[0],
          localPath: root,
          checks: {
            ...example.repositories[0]!.checks,
            compile: [process.execPath, '-e', script],
            unit: [process.execPath, '-e', 'process.exit(0)'],
          },
        },
      ],
    })
    const task = {
      id: 'task',
      target: config.repositories[0]!,
      input: {
        sourceProjectId: '123456',
        externalRequirementId: '1',
        revision: '1',
        deliveryKey: 'd',
        title: 'x',
        body: 'x',
        sourceUrl: 'https://example.com',
      },
      state: 'verifying' as const,
      revision: 0,
      attempts: 0,
      nextAt: 0,
      evidence: {
        commit,
        worktree: {
          path: root,
          branch: 'main',
          baseCommit: commit,
          repositoryRoot: root,
        },
      },
    }
    const stages = createStages(
      ctx,
      config,
      store,
      {} as never,
      {} as never,
      {} as never,
      async () => 'unused',
    )
    expect(
      await stages.verifying!(task, new AbortController().signal),
    ).toMatchObject({ kind: 'blocked', error: 'Checks changed candidate HEAD' })
    expect(git('status', '--porcelain')).toBe('')
  } finally {
    await ctx.fiber.dispose()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
}, 15000)
