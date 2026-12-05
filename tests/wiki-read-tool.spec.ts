import { expect, test } from 'vitest'
import { createWikiReader } from '../src/wiki/read-tool.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import { DisclosurePage } from '../src/wiki/disclosure.ts'

test('pinned reads count repeated calls and reject foreign pages without leaking content', async () => {
  const page = DisclosurePage.parse({
    pageId: 'projects/repo-44/components/app',
    title: 'App',
    level: 1,
    body: 'first\nsecond\nthird\n',
    sources: [],
    children: [],
  })
  const snapshot = {
    version: 1 as const,
    snapshotId: 'a'.repeat(64),
    repoId: '44',
    sourceCommit: 'b'.repeat(40),
    createdAt: new Date().toISOString(),
    pages: [],
    bytes: 10,
  }
  const reader = createWikiReader(
    {
      async page() {
        return page
      },
    },
    snapshot,
    { ...ConfigSchema.parse(example).wikiDisclosure, maxReads: 2 },
    snapshot.sourceCommit,
  )
  expect(
    (await reader.read({ pageId: page.pageId, startLine: 2, lineCount: 1 }))
      .text,
  ).toBe('second')
  await expect(
    reader.read({ pageId: 'projects/repo-55/components/app' }),
  ).rejects.toMatchObject({ code: 'LYLFLOW_WIKI_PROJECT_MISMATCH' })
  await reader.read({ pageId: page.pageId, lineCount: 1 })
  await expect(reader.read({ pageId: page.pageId })).rejects.toMatchObject({
    code: 'LYLFLOW_WIKI_READ_BUDGET',
  })
})
test('parallel tool calls cannot exceed the task read count', async () => {
  const page = DisclosurePage.parse({
    pageId: 'projects/repo-44/components/app',
    title: 'App',
    level: 1,
    body: 'first\n',
    sources: [],
    children: [],
  })
  const reader = createWikiReader(
    {
      async page() {
        await Promise.resolve()
        return page
      },
    },
    {
      version: 1,
      snapshotId: 'a'.repeat(64),
      repoId: '44',
      sourceCommit: 'b'.repeat(40),
      createdAt: '',
      pages: [],
      bytes: 1,
    } as never,
    { ...ConfigSchema.parse(example).wikiDisclosure, maxReads: 1 },
    'b'.repeat(40),
  )
  const result = await Promise.allSettled([
    reader.read({ pageId: page.pageId }),
    reader.read({ pageId: page.pageId }),
  ])
  expect(result.filter((value) => value.status === 'fulfilled')).toHaveLength(1)
})
