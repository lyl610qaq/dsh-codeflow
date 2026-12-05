import { test, expect } from 'vitest'
import {
  mkdtemp,
  writeFile,
  mkdir,
  readFile,
  rm,
  unlink,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { CommandPort } from '../src/verify.ts'
import { commitImplementation } from '../src/host-commit.ts'

test('Host commits linked-checkout edits without running repository hooks or granting model Git access', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-host-commit-'))
  const repo = join(root, 'repo'),
    checkout = join(root, 'checkout')
  const git = (args: string[], cwd = repo) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  try {
    await mkdir(repo)
    git(['init'])
    git(['config', 'user.name', 'Fixture'])
    git(['config', 'user.email', 'fixture@example.invalid'])
    await writeFile(join(repo, 'file.txt'), 'before\n')
    git(['add', '.'])
    git(['commit', '-m', 'initial'])
    git(['worktree', 'add', '-b', 'candidate', checkout])
    await writeFile(
      join(repo, '.git/hooks/pre-commit'),
      '#!/bin/sh\nexit 99\n',
      { mode: 0o755 },
    )
    await writeFile(join(checkout, 'file.txt'), 'after\n')
    const port: CommandPort = {
      async run(argv, cwd, _signal, _limits, env) {
        expect(env?.GIT_CONFIG_COUNT).toBe('0')
        const stdout = execFileSync(argv[0]!, argv.slice(1), {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, ...env },
        })
        return { code: 0, text: stdout, stdout, empty: true, lossy: false }
      },
    }
    const profile = {
      compile: ['git'],
      unit: ['git'],
      timeoutMs: 10000,
      graceMs: 1000,
      outputBytes: 100000,
    }
    const sha = await commitImplementation(
      port,
      checkout,
      repo,
      'candidate',
      root,
      profile,
      'Implement requirement 2',
      new AbortController().signal,
    )
    expect(sha).toBe(git(['rev-parse', 'HEAD'], checkout))
    expect(git(['status', '--porcelain'], checkout)).toBe('')
    expect(await readFile(join(repo, 'file.txt'), 'utf8')).toBe('before\n')
    git(['config', 'filter.custom.clean', 'node filter.cjs'])
    await writeFile(
      join(checkout, '.gitattributes'),
      'file.txt filter=custom\n',
    )
    await writeFile(join(checkout, 'file.txt'), 'filtered\n')
    await expect(
      commitImplementation(
        port,
        checkout,
        repo,
        'candidate',
        root,
        profile,
        'filter',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'LYLFLOW_CANDIDATE_GIT_FILTER' })
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(sha)
    const original = await readFile(join(checkout, '.git'), 'utf8')
    const fake = join(checkout, '.fake-admin')
    await mkdir(fake)
    await writeFile(join(fake, 'commondir'), join(repo, '.git'))
    await writeFile(join(fake, 'HEAD'), 'ref: refs/heads/candidate\n')
    await unlink(join(checkout, '.git'))
    await writeFile(join(checkout, '.git'), 'gitdir: ' + fake + '\n')
    await expect(
      commitImplementation(
        port,
        checkout,
        repo,
        'candidate',
        root,
        profile,
        'forged',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'LYLFLOW_WORKTREE_IDENTITY' })
    await writeFile(join(checkout, '.git'), original)
    expect(git(['rev-parse', 'HEAD'], checkout)).toBe(sha)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 20000)
