import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
import { collectSources } from '../src/wiki/source-snapshot.ts'
import { Git } from '../src/git.ts'

test('sources and manifest come from the pinned commit and reject secret files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wiki-git-'))
  const command = (args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  const signal = new AbortController().signal
  const limits = {
    timeoutMs: 10000,
    outputBytes: 1000000,
    graceMs: 100,
    compile: ['true'],
    unit: ['true'],
  }
  const git = new Git(
    {
      async run(argv) {
        const text = command(argv.slice(2))
        return { code: 0, empty: true, lossy: false, text, stdout: text }
      },
    },
    root,
    limits,
  )
  try {
    command(['init'])
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src/App.java'), 'class Committed {}\n')
    await writeFile(
      join(root, 'manifest.json'),
      JSON.stringify({
        version: 1,
        repoId: '44',
        overviewPage: 'concepts/project-overview',
        modules: [
          {
            id: 'app',
            title: 'Application',
            sources: ['src/App.java'],
            tests: [],
          },
        ],
        exclude: [],
      }),
    )
    command(['add', '.'])
    command([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      'fixture',
    ])
    const commit = command(['rev-parse', 'HEAD']).trim()
    await writeFile(join(root, 'src/App.java'), 'class Workspace {}\n')
    const result = await collectSources(
      git,
      commit,
      'manifest.json',
      '44',
      { maxSourceBytes: 10000, maxBuildBytes: 100000 },
      signal,
    )
    expect(result.files[0]?.text).toContain('Committed')
    expect(result.files[0]?.ref.commit).toBe(commit)
    await writeFile(
      join(root, 'src/App.java'),
      'String api_key = "very-secret-value";\n',
    )
    command(['add', '.'])
    command([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      'secret',
    ])
    await expect(
      collectSources(
        git,
        command(['rev-parse', 'HEAD']).trim(),
        'manifest.json',
        '44',
        { maxSourceBytes: 10000, maxBuildBytes: 100000 },
        signal,
      ),
    ).rejects.toMatchObject({
      code: 'LYLFLOW_WIKI_SENSITIVE_SOURCE',
      message: expect.not.stringContaining('very-secret-value'),
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 20000)
