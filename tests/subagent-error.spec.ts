import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { runChild } from '../src/dsh-agents.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'

test('child failure reports provider diagnostics and releases the activation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-child-error-'))
  await writeFile(join(root, 'README.md'), '# Fixture\n')
  const ctx = new Context()
  let released = 0
  ctx.provide('subagents', {
    async startActivation() {
      return {
        result: Promise.resolve({
          output: [],
          stopReason: 'error',
          diagnostic: 'No model configured',
        }),
        async dispose() {
          released++
        },
      }
    },
  } as never)
  const config = ConfigSchema.parse(example)
  try {
    await expect(
      runChild(
        ctx,
        {} as never,
        root,
        'planning',
        'Read source',
        { type: 'object', properties: {} },
        config,
        config.repositories[0]!.checks,
        new AbortController().signal,
      ),
    ).rejects.toThrow('No model configured')
    expect(released).toBe(1)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
