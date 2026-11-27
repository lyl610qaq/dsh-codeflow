import { test, expect } from 'vitest'
import {
  verificationAllowsPublish,
  runRepositoryChecks,
} from '../src/verify.ts'
test('a candidate or profile change invalidates passing evidence', () => {
  const profile = {
    compile: ['node', 'compile.js'],
    unit: ['node', 'test.js'],
    timeoutMs: 1000,
    outputBytes: 1024,
    graceMs: 100,
  }
  const report = {
    commit: 'a',
    profileDigest: 'bad',
    compile: { status: 'passed' },
    unit: { status: 'passed' },
  }
  expect(verificationAllowsPublish(report, 'a', profile)).toBe(false)
  expect(verificationAllowsPublish(undefined, 'a', profile)).toBe(false)
})
test('unit checks never start after compilation fails', async () => {
  let calls = 0
  const result = await runRepositoryChecks(
    {
      async run() {
        calls++
        return { code: 1, text: 'compile error', empty: true }
      },
    },
    '.',
    {
      compile: ['node'],
      unit: ['node'],
      timeoutMs: 1000,
      outputBytes: 1024,
      graceMs: 100,
    },
    new AbortController().signal,
  )
  expect(result.compile.status).toBe('failed')
  expect(result.unit.status).toBe('not_run')
  expect(calls).toBe(1)
})
