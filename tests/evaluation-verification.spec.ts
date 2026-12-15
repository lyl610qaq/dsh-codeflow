import { expect, test } from 'vitest'
import { access, writeFile } from 'node:fs/promises'
import { join, dirname, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { rm } from 'node:fs/promises'
import { LylflowError } from '../src/error.ts'
import {
  runEvidenceVerification,
  verificationIdentity,
  verificationJob,
} from '../src/evaluation/verification.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import type { CommandPort } from '../src/verify.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'

function fixture() {
  const config = ConfigSchema.parse(example),
    repo = config.repositories[0]!
  repo.verificationProfiles.smoke = {
    ...repo.checks,
    compile: ['fixture-compile'],
    unit: ['fixture-unit'],
  }
  const commit = 'a'.repeat(40)
  return {
    config,
    repo,
    commit,
    context: {
      config,
      repoId: repo.repoId,
      commit,
      environment: () => 'host-environment-v1',
    },
  }
}

test('verification is disabled by default and accepts only configured profiles and commits', async () => {
  const f = fixture()
  const port: CommandPort = {
    async run() {
      throw Error('must not launch')
    },
  }
  await expect(
    runEvidenceVerification(
      { ...f.context, port },
      'smoke',
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_VERIFICATION_DISABLED' })
  f.config.evaluation.verificationEnabled = true
  await expect(
    runEvidenceVerification(
      { ...f.context, port },
      'shell',
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_HANDLE_DENIED' })
  await expect(
    runEvidenceVerification(
      { ...f.context, port, commit: 'main' },
      'smoke',
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_HANDLE_DENIED' })
})

test('verification executes a configured profile in a temporary fixed checkout and cleans after settlement', async () => {
  const f = fixture()
  f.config.evaluation.verificationEnabled = true
  const calls: { argv: readonly string[]; cwd: string }[] = []
  const port: CommandPort = {
    async run(argv, cwd) {
      calls.push({ argv, cwd })
      if (argv[0] === 'fixture-compile')
        await writeFile(join(cwd, 'generated.txt'), 'temporary')
      const text = argv.includes('rev-parse') ? f.commit : ''
      return { code: 0, empty: true, text, stdout: text }
    },
  }
  const result = await runEvidenceVerification(
    { ...f.context, port },
    'smoke',
    new AbortController().signal,
  )
  expect(JSON.parse(result.body)).toMatchObject({
    commit: f.commit,
    profile: 'smoke',
    status: 'passed',
  })
  const check = calls.find((c) => c.argv[0] === 'fixture-compile')!
  expect(check.cwd).not.toBe(f.repo.localPath)
  expect(calls.some((c) => c.argv.includes(f.commit))).toBe(true)
  await expect(access(check.cwd)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('verification identity binds configuration and Host execution environment', () => {
  const f = fixture(),
    first = verificationIdentity(f.context, 'smoke')
  f.repo.verificationProfiles.smoke!.unit = ['other-command']
  expect(verificationIdentity(f.context, 'smoke')).not.toBe(first)
  expect(
    verificationIdentity(
      { ...f.context, environment: () => 'another-host' },
      'smoke',
    ),
  ).not.toBe(verificationIdentity(f.context, 'smoke'))
})

test('verification cancellation settles the process before temporary checkout cleanup', async () => {
  const f = fixture()
  f.config.evaluation.verificationEnabled = true
  const abort = new AbortController()
  let cwd = '',
    settled = false
  const port: CommandPort = {
    async run(argv, directory, signal) {
      if (argv[0] === 'fixture-compile') {
        cwd = directory
        abort.abort()
        await access(directory)
        settled = true
        signal.throwIfAborted()
      }
      const text = argv.includes('rev-parse') ? f.commit : ''
      return { code: 0, empty: true, text, stdout: text }
    },
  }
  await expect(
    runEvidenceVerification({ ...f.context, port }, 'smoke', abort.signal),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(settled).toBe(true)
  await expect(access(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('unobservable verification processes retain their checkout for Host quarantine', async () => {
  const f = fixture()
  f.config.evaluation.verificationEnabled = true
  let checkout = ''
  const port: CommandPort = {
    async run(argv, cwd) {
      if (argv[0] === 'fixture-compile') {
        checkout = cwd
        throw new LylflowError(
          'PROCESS_RETAINED',
          'Fixture process termination is unobservable',
        )
      }
      return { code: 0, empty: true, text: '' }
    },
  }
  try {
    await expect(
      runEvidenceVerification(
        { ...f.context, port },
        'smoke',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'LYLFLOW_PROCESS_RETAINED' })
    await expect(access(checkout)).resolves.toBeUndefined()
  } finally {
    if (checkout) {
      const directory = dirname(checkout)
      expect(basename(directory)).toMatch(/^lylflow-verify-/)
      await rm(directory, { recursive: true, force: true })
    }
  }
})

test('truncated assertion output remains explicitly incomplete evidence', async () => {
  const f = fixture()
  f.config.evaluation.verificationEnabled = true
  const port: CommandPort = {
    async run(argv) {
      const text = argv.includes('rev-parse') ? f.commit : ''
      return {
        code: 0,
        empty: true,
        text,
        stdout: text,
        lossy: argv[0] === 'fixture-unit',
      }
    },
  }
  const result = await runEvidenceVerification(
    { ...f.context, port },
    'smoke',
    new AbortController().signal,
  )
  expect(result.complete).toBe(false)
  expect(JSON.parse(result.body).outputTruncated).toBe(true)
})

test('verification lifecycle is durable before the first process launches and settles after cleanup', async () => {
  const f = fixture(),
    records = new SqliteStore(':memory:'),
    store = new EvaluationStore(records, f.config.evaluation)
  f.config.evaluation.verificationEnabled = true
  const lifecycle = {
    store,
    owner: 'candidate-owner',
    operationId: 'verification-job-1',
  }
  const port: CommandPort = {
    async run(argv, cwd) {
      expect(
        verificationJob(store, f.repo.repoId, lifecycle.operationId),
      ).toMatchObject({ state: 'started', checkout: cwd })
      const text = argv.includes('rev-parse') ? f.commit : ''
      return { code: 0, empty: true, text, stdout: text }
    },
  }
  try {
    await runEvidenceVerification(
      { ...f.context, port, lifecycle },
      'smoke',
      new AbortController().signal,
    )
    const saved = verificationJob(store, f.repo.repoId, lifecycle.operationId)!
    expect(saved.state).toBe('settled')
    await expect(access(saved.checkout!)).rejects.toMatchObject({
      code: 'ENOENT',
    })
  } finally {
    records.close()
  }
})

test('a started verification from a crashed Host blocks a new verification without launching it', async () => {
  const f = fixture(),
    records = new SqliteStore(':memory:'),
    store = new EvaluationStore(records, f.config.evaluation)
  f.config.evaluation.verificationEnabled = true
  store.writeChunked(
    'evaluation-verification-jobs:' + f.repo.repoId,
    'old-job',
    {
      operationId: 'old-job',
      owner: 'candidate-owner',
      profile: 'smoke',
      commit: f.commit,
      version: 'old-version',
      state: 'started',
      startedAt: new Date().toISOString(),
      checkout: join(tmpdir(), 'retained-checkout'),
    },
  )
  records.put(
    'evaluation-verification-active:' + f.repo.repoId,
    'candidate-owner',
    { operationId: 'old-job' },
  )
  let launches = 0
  const port: CommandPort = {
    async run() {
      launches++
      throw Error('must not launch')
    },
  }
  try {
    await expect(
      runEvidenceVerification(
        {
          ...f.context,
          port,
          lifecycle: {
            store,
            owner: 'candidate-owner',
            operationId: 'new-job',
          },
        },
        'smoke',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'LYLFLOW_EVALUATION_VERIFICATION_QUARANTINED',
    })
    expect(launches).toBe(0)
    expect(verificationJob(store, f.repo.repoId, 'old-job')).toMatchObject({
      state: 'started',
    })
  } finally {
    records.close()
  }
})
