import { expect, test } from 'vitest'
import { runRepositoryChecks } from '../src/verify.ts'
import { LylflowError } from '../src/error.ts'
test('an unobservable process tree propagates quarantine instead of an ordinary failed check', async () => {
  const port = {
    async run() {
      throw new LylflowError('PROCESS_RETAINED', 'unknown tree')
    },
  }
  const checks = {
    compile: ['node'],
    unit: ['node'],
    timeoutMs: 100,
    outputBytes: 1024,
    graceMs: 100,
  }
  await expect(
    runRepositoryChecks(port, '.', checks, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'LYLFLOW_PROCESS_RETAINED' })
})
