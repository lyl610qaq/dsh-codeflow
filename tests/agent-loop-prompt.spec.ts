import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createLoopHost } from './fixtures/requirement-loop-host.mjs'
import { runChild } from '../src/dsh-agents.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'

test('real child activation records the supplied Wiki excerpt in model input and Session history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-real-loop-'))
  await writeFile(join(root, 'README.md'), '# Project\n')
  const { ctx, requests } = await createLoopHost(root, async () => ({
    summary: 'done',
  }))
  try {
    const handle = await ctx.agents.create({
      sessionId: SessionId('parent'),
      agentOptions: { provider: 'fixture', model: 'fixture' },
      meta: { cwd: root, agentPreset: 'fixture' },
    })
    const config = ConfigSchema.parse({ ...example, agentPreset: 'fixture' })
    const result = await runChild(
      ctx,
      handle.agent,
      root,
      'planning',
      'Wiki page projects/repo-44/changes/a digest-123 merge-456',
      {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
        additionalProperties: false,
      },
      config,
      config.repositories[0]!.checks,
      new AbortController().signal,
    )
    expect(result).toEqual({ summary: 'done' })
    expect(JSON.stringify(requests)).toContain('digest-123')
    const child = (await ctx.sessionPersistence.list()).find(
      (snapshot) => snapshot.header.id !== 'parent',
    )
    expect(child).toBeDefined()
    const stored = await ctx.sessionPersistence.open(child!.header.id, 'read')
    try {
      expect(JSON.stringify(await stored.read())).toContain('digest-123')
    } finally {
      await stored.close()
    }
    await handle.dispose()
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
