import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'

test('a queued abort interrupts the vector corpus between bounded pages', async () => {
  const store = new SqliteStore(':memory:')
  for (let n = 0; n < 100; n++)
    store.put('vectors:44', String(n), {
      id: 'projects/repo-44/sources/a' + n,
      digest: 'd',
      model: 'one',
      generation: 1,
      vector: [1, 0],
    })
  const controller = new AbortController()
  let pages = 0
  const page = store.page.bind(store)
  store.page = (...args) => {
    pages++
    return page(...args)
  }
  const index = new WikiIndex(
    store,
    {
      async read() {
        return null
      },
    },
    {
      model: 'one',
      async embed() {
        return [1, 0]
      },
    },
    { maxRows: 1, maxBytes: store.maxRecordBytes, dimensions: 2, topK: 1 },
  )
  const abort = setImmediate(() => controller.abort())
  try {
    await expect(index.search('44', 'q', controller.signal)).rejects.toThrow()
    expect(pages).toBeLessThan(100)
  } finally {
    clearImmediate(abort)
    store.close()
  }
})
