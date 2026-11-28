import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { z } from 'zod'
import { SqliteStore } from '../src/sqlite-store.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'
import { IndexJobs } from '../src/wiki/index-jobs.ts'

test('same-text restore fences an older embedding and excerpts retain source citations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-generation-'))
  const store = new SqliteStore(':memory:')
  const wiki = new Wiki(root, store, {
    maxBytes: 8192,
    pageSize: 2,
    exclusive: true,
  })
  const id = 'projects/repo-44/sources/a'
  let release!: (value: number[]) => void
  let entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  let delayed = true
  const provider = {
    model: 'one',
    async embed() {
      if (delayed) {
        entered()
        return new Promise<number[]>((resolve) => {
          release = resolve
        })
      }
      return [1, 0]
    },
  }
  const index = new WikiIndex(store, wiki, provider, {
    maxRows: 2,
    maxBytes: store.maxRecordBytes,
    dimensions: 2,
    topK: 1,
    contextBytes: 512,
  })
  try {
    await wiki.write(id, 'A', '正文'.repeat(1000) + '\n\nSource commit:abc')
    const page = (await wiki.read(id))!
    const pending = index.index('44', id, new AbortController().signal)
    await started
    await wiki.mutate(
      {
        kind: 'restore',
        operationId: 'restore',
        id,
        expectedDigest: page.digest,
        title: page.title,
        text: page.body,
        sourceText: page.text,
      },
      new AbortController().signal,
    )
    release([1, 0])
    expect(await pending).toBe(false)
    expect(store.count('vectors:44')).toBe(0)
    delayed = false
    expect(await index.index('44', id, new AbortController().signal)).toBe(true)
    const hits = await index.search(
      '44',
      'question',
      new AbortController().signal,
    )
    expect(Buffer.byteLength(JSON.stringify(hits))).toBeLessThanOrEqual(514)
    expect(hits[0]?.sources).toContain('commit:abc')
    expect(hits[0]?.truncated).toBe(true)
    store.delete('wiki-index', id)
    new IndexJobs(store, index, 2, 0).reconcile(['44'], 'two', 2)
    expect(
      store.get('wiki-index', id, z.object({ generation: z.number() }))
        ?.generation,
    ).toBe(2)
  } finally {
    await wiki.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
