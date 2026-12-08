import { test, expect } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'
import { holdPageRevision } from '../src/evaluation/eligibility.ts'
test('pending external revisions cannot be embedded or recalled', async () => {
  const store = new SqliteStore(':memory:')
  const id = 'projects/repo-44/sources/a'
  let body = 'old'
  const wiki = {
    async read() {
      return { id, title: 'A', body, digest: body }
    },
  }
  let calls = 0
  const index = new WikiIndex(
    store,
    wiki,
    {
      model: 'm1',
      async embed() {
        calls++
        return [1, 0]
      },
    },
    { maxRows: 8, maxBytes: 1048576, dimensions: 2, topK: 1 },
  )
  try {
    await index.index('44', id, new AbortController().signal)
    holdPageRevision(store, {
      repoId: '44',
      pageId: id,
      allowedDigest: 'old',
      allowedGeneration: 0,
      operationId: 'decision',
      blockedDigest: 'new',
      reason: 'Selected file awaiting evaluation',
    })
    body = 'new'
    expect(await index.index('44', id, new AbortController().signal)).toBe(
      false,
    )
    expect(calls).toBe(1)
    expect(
      await index.search('44', 'query', new AbortController().signal),
    ).toEqual([])
  } finally {
    store.close()
  }
})
test('search snapshots contain exactly the bounded UTF-8 fragments returned for injection', async () => {
  const store = new SqliteStore(':memory:')
  const body = '汉字😀\\\"\n'.repeat(100)
  const wiki = {
    async read(id: string) {
      return { id, title: '标题', body, digest: 'body-v1' }
    },
  }
  let embeddings = 0
  const index = new WikiIndex(
    store,
    wiki,
    {
      model: 'embed-v1',
      async embed() {
        embeddings++
        return [1, 0]
      },
    },
    {
      maxRows: 8,
      maxBytes: 1048576,
      dimensions: 2,
      topK: 2,
      contextBytes: 400,
    },
  )
  try {
    await index.index(
      '44',
      'projects/repo-44/sources/a',
      new AbortController().signal,
    )
    const result = await index.searchWithSnapshot(
      '44',
      '需求',
      new AbortController().signal,
      { baselineSha: 'main-sha' },
    )
    expect(embeddings).toBe(2)
    expect(
      result.snapshot.injected.map(
        ({ pageId, digest, title, body, sources, truncated }) => ({
          id: pageId,
          digest,
          title,
          body,
          sources,
          truncated,
        }),
      ),
    ).toEqual(result.pages)
    expect(
      Buffer.byteLength(JSON.stringify(result.pages)),
    ).toBeLessThanOrEqual(400)
    expect(result.pages[0]?.truncated).toBe(true)
    expect(result.pages[0]?.body).not.toMatch(/[\uD800-\uDBFF]$/)
    expect(result.snapshot.injected[0]?.body).toBe(result.pages[0]?.body)
  } finally {
    store.close()
  }
})
test('an empty page is omitted when its final metadata cannot fit the context budget', async () => {
  const store = new SqliteStore(':memory:')
  const pageId = 'projects/repo-44/sources/empty'
  const wiki = {
    async read() {
      return { id: pageId, title: 'Empty', body: '', digest: 'empty' }
    },
  }
  const bytes = Buffer.byteLength(
    JSON.stringify([
      {
        id: pageId,
        title: 'Empty',
        body: '',
        digest: 'empty',
        sources: [],
        truncated: true,
      },
    ]),
  )
  const index = new WikiIndex(
    store,
    wiki,
    {
      model: 'm1',
      async embed() {
        return [1, 0]
      },
    },
    {
      maxRows: 8,
      maxBytes: 1048576,
      dimensions: 2,
      topK: 1,
      contextBytes: bytes,
    },
  )
  try {
    await index.index('44', pageId, new AbortController().signal)
    expect(
      await index.search('44', 'query', new AbortController().signal),
    ).toEqual([])
  } finally {
    store.close()
  }
})
test('a late embedding cannot replace a newer page revision', async () => {
  const store = new SqliteStore(':memory:')
  let release!: (v: number[]) => void
  let body = 'old'
  const wiki = {
    async read(id: string) {
      return { id, title: 'Title', body, digest: body }
    },
    listPage() {
      return []
    },
  }
  const embedding = {
    model: 'm1',
    async embed(text: string) {
      return text === 'old'
        ? await new Promise<number[]>((r) => {
            release = r
          })
        : [0, 1]
    },
  }
  const index = new WikiIndex(store, wiki, embedding, {
    maxRows: 8,
    maxBytes: 1048576,
    dimensions: 2,
    topK: 2,
  })
  const first = index.index(
    '44',
    'projects/repo-44/sources/a',
    new AbortController().signal,
  )
  await new Promise<void>((r) => setImmediate(r))
  body = 'new'
  await index.index(
    '44',
    'projects/repo-44/sources/a',
    new AbortController().signal,
  )
  release([1, 0])
  await first
  expect(
    (await index.search('44', 'query', new AbortController().signal))[0]
      ?.body,
  ).toBe('new')
  expect(
    await index.search('45', 'query', new AbortController().signal),
  ).toEqual([])
  store.close()
})
