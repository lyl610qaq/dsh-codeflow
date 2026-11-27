import { Context } from '@deepseek-ai/cordis'
import Local from '@deepseek-ai/dsh-subprocess-local'
import { test, expect } from 'vitest'
import { commandPort } from '../src/subprocess.ts'
import { runRepositoryChecks } from '../src/verify.ts'
test('runs actual Node checks through the DSH process tree and drains timeout', async () => {
  const ctx = new Context()
  ctx.provide('sandbox', {
    async confine(argv: readonly string[]) {
      return { argv: [...argv] }
    },
  } as never)
  await ctx.plugin(Local)
  try {
    const port = commandPort(ctx)
    const config = {
      compile: [process.execPath, '-e', 'process.stdout.write("compiled")'],
      unit: [process.execPath, '-e', 'process.exit(2)'],
      timeoutMs: 5000,
      graceMs: 2000,
      outputBytes: 1024,
    }
    const result = await runRepositoryChecks(
      port,
      process.cwd(),
      config,
      new AbortController().signal,
    )
    expect(result.compile.status).toBe('passed')
    expect(result.unit.status).toBe('failed')
    const timed = await runRepositoryChecks(
      port,
      process.cwd(),
      {
        ...config,
        compile: [process.execPath, '-e', 'setInterval(()=>{},1000)'],
        timeoutMs: 100,
      },
      new AbortController().signal,
    )
    expect(timed.compile.status).toBe('failed')
    expect(timed.unit.status).toBe('not_run')
  } finally {
    await ctx.fiber.dispose()
  }
}, 15000)
