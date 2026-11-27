import { test, expect } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'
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
    (await index.search('44', 'query', new AbortController().signal))[0]?.body,
  ).toBe('new')
  expect(
    await index.search('45', 'query', new AbortController().signal),
  ).toEqual([])
  store.close()
})
