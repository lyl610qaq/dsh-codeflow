import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createLoopHost } from './fixtures/requirement-loop-host.mjs'
import { runChild } from '../src/dsh-agents.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import { createWikiReader } from '../src/wiki/read-tool.ts'
import { DisclosurePage } from '../src/wiki/disclosure.ts'
import { WikiSnapshot } from '../src/wiki/snapshots.ts'

test('planning can call pinned Wiki reads and replays L0, actual page text and failures from Session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-wiki-loop-'))
  await writeFile(join(root, 'README.md'), '# Project\n')
  let turn = 0
  const { ctx, requests } = await createLoopHost(root, async () => {
    turn++
    if (turn === 1)
      return {
        __tool: 'lylflow_wiki_read',
        args: { pageId: 'projects/repo-44/sources/evidence', lineCount: 1 },
      }
    if (turn === 2)
      return {
        __tool: 'lylflow_wiki_read',
        args: { pageId: 'projects/repo-55/sources/evidence' },
      }
    return { summary: 'done' }
  })
  try {
    const handle = await ctx.agents.create({
      sessionId: SessionId('parent'),
      agentOptions: { provider: 'fixture', model: 'fixture' },
      meta: { cwd: root, agentPreset: 'fixture' },
    })
    const config = ConfigSchema.parse({ ...example, agentPreset: 'fixture' })
    const snapshot = WikiSnapshot.parse({
      version: 1,
      snapshotId: 'a'.repeat(64),
      repoId: '44',
      sourceCommit: 'b'.repeat(40),
      createdAt: '',
      bytes: 10,
      pages: [],
    })
    const binding = createWikiReader(
      {
        async page(_snapshot, pageId) {
          return DisclosurePage.parse({
            pageId,
            title: 'Source',
            level: 2,
            body: 'unique-pinned-evidence\n',
            sources: [],
            children: [],
          })
        },
      },
      snapshot,
      config.wikiDisclosure,
      snapshot.sourceCommit,
    )
    await runChild(
      ctx,
      handle.agent,
      root,
      'planning',
      'L0 overview-only-marker',
      {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
        additionalProperties: false,
      },
      config,
      config.repositories[0]!.checks,
      new AbortController().signal,
      undefined,
      undefined,
      binding,
    )
    expect(JSON.stringify(requests[0])).toContain('overview-only-marker')
    expect(JSON.stringify(requests[0])).not.toContain('unique-pinned-evidence')
    expect(JSON.stringify(requests)).toContain('unique-pinned-evidence')
    const child = (await ctx.sessionPersistence.list()).find(
      (snapshot) => snapshot.header.id !== 'parent',
    )!
    const reader = await ctx.sessionPersistence.open(child.header.id, 'read')
    try {
      const logged = JSON.stringify(await reader.read())
      expect(logged).toContain('overview-only-marker')
      expect(logged).toContain('unique-pinned-evidence')
      expect(logged).toContain('LYLFLOW_WIKI_PROJECT_MISMATCH')
    } finally {
      await reader.close()
    }
    await handle.dispose()
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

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
