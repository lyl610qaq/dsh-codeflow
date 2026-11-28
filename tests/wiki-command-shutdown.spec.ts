import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import example from '../config.example.json'
import { ConfigSchema } from '../src/config.ts'
import { apply } from '../src/index.ts'
import { Migration } from '../src/wiki/migration.ts'

test('Host disposal aborts and joins an admitted migration dry run before releasing storage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-command-close-'))
  const ctx = new Context(),
    agentCtx = new Context()
  const handlers = new Map<
    string,
    (input: { rawInput: string }) => Promise<unknown>
  >()
  agentCtx.provide('commands', {
    register(value: {
      name: string
      handler: (input: { rawInput: string }) => Promise<unknown>
    }) {
      handlers.set(value.name, value.handler)
      return () => handlers.delete(value.name)
    },
  } as never)
  ctx.provide('commands', {} as never)
  ctx.provide('webServer', {
    host: '127.0.0.1',
    register() {
      return () => {}
    },
  } as never)
  ctx.provide('credentials', {
    async resolve() {
      return { value: 'fixture' }
    },
  } as never)
  ctx.provide('agentPresets', {
    async resolve() {
      return { id: 'standard' }
    },
  } as never)
  ctx.provide('agents', {
    get() {
      return { id: 'owner', ctx: agentCtx }
    },
  } as never)
  ctx.provide('subagents', {} as never)
  ctx.provide('subprocess', {} as never)
  ctx.provide('worktrees', {} as never)
  await ctx.plugin(Storage)
  let release!: () => void,
    entered!: () => void,
    signal: AbortSignal | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const spy = vi
    .spyOn(Migration.prototype, 'plan')
    .mockImplementation(async function (_repo, activeSignal) {
      signal = activeSignal
      entered()
      await gate
      activeSignal.throwIfAborted()
      return { id: 'run', repo: '44', state: 'planned', cursor: '', count: 0 }
    })
  let command: Promise<unknown> | undefined,
    disposing: Promise<unknown> | undefined
  try {
    const config = ConfigSchema.parse({
      ...example,
      dataRoot: root,
      wikiRoot: join(root, 'wiki'),
      operatorSessionIds: ['owner'],
      repositories: [
        { ...example.repositories[0], repository: 'o/r', repoId: '44' },
      ],
    })
    await apply(ctx, config)
    command = handlers.get('wiki-migrate')!({ rawInput: 'o/r' }).catch(
      (error) => error,
    )
    await started
    let disposed = false
    disposing = ctx.fiber.dispose().then(() => {
      disposed = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(signal?.aborted).toBe(true)
    expect(disposed).toBe(false)
  } finally {
    release()
    await command
    await disposing
    spy.mockRestore()
    await ctx.fiber.dispose()
    await agentCtx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
