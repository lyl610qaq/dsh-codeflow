import { test, expect } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'
import { holdPageRevision } from '../src/evaluation/eligibility.ts'
import { measureRetrieval } from '../src/evaluation/retrieval.ts'
import { EvaluationAdmission } from '../src/evaluation/admission.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { EvaluationPolicy } from '../src/evaluation/policy.ts'

function fixture(topK = 2) {
  const store = new SqliteStore(':memory:')
  const pages = new Map(
    ['a', 'b', 'c'].map((key) => {
      const id = 'projects/repo-44/sources/' + key
      store.put('vectors:44', id, {
        id,
        digest: key,
        model: 'm1',
        generation: 1,
        vector: key === 'a' ? [1, 0] : [0, 1],
      })
      return [id, { id, title: key, body: key, digest: key }] as const
    }),
  )
  const provider = {
    model: 'm1',
    async embed(_text: string, _signal: AbortSignal) {
      return [1, 0]
    },
  }
  const wiki = {
    async read(id: string) {
      return pages.get(id) ?? null
    },
  }
  const limits = { maxRows: 1, maxBytes: 1048576, dimensions: 2, topK }
  return {
    store,
    pages,
    provider,
    wiki,
    limits,
    index: new WikiIndex(store, wiki, provider, limits),
  }
}

test('progressive change retrieval skips unreviewed versions and source pages', async () => {
  const f = fixture()
  try {
    const policy = EvaluationPolicy.parse({})
    const admission = new EvaluationAdmission(
      new EvaluationStore(f.store, policy),
      () => policy,
    )
    const id = 'projects/repo-44/changes/manual'
    f.store.put('vectors:44', id, {
      id,
      digest: 'manual',
      model: 'm1',
      generation: 1,
      vector: [1, 0],
    })
    const signal = new AbortController().signal
    const result = await f.index.searchWithSnapshot('44', 'query', signal, {
      admittedChanges: admission,
    })
    expect(result.snapshot.coverage.status).toBe('complete')
    expect(result.snapshot.ranked).toEqual([])
    expect(result.pages).toEqual([])
    expect(result.snapshot.corpusSnapshotDigest).not.toBe(
      (await f.index.currentCorpus('44', signal)).corpusSnapshotDigest,
    )
  } finally {
    f.store.close()
  }
})

test('corpus identity is independent of query, topK and actual returned pages', async () => {
  const f = fixture()
  try {
    const signal = new AbortController().signal
    const first = await f.index.searchWithSnapshot('44', 'one', signal)
    const second = await new WikiIndex(f.store, f.wiki, f.provider, {
      ...f.limits,
      topK: 1,
    }).searchWithSnapshot('44', 'two', signal)
    expect(first.snapshot.corpusSnapshotDigest).toBeTypeOf('string')
    expect(first.snapshot.corpusSnapshotDigest).toBe(
      second.snapshot.corpusSnapshotDigest,
    )
    expect(first.snapshot.retrievalResultDigest).not.toBe(
      second.snapshot.retrievalResultDigest,
    )
    const reference = {
      repoId: '44',
      queryDigest: first.snapshot.queryDigest,
      corpusSnapshotDigest: first.snapshot.corpusSnapshotDigest!,
      baselineSha: null,
      referenceVersion: 'gold',
      complete: true,
      expectedPageIds: first.pages.map((page) => page.id),
    }
    const reduced = await new WikiIndex(f.store, f.wiki, f.provider, {
      ...f.limits,
      topK: 1,
    }).searchWithSnapshot('44', 'one', signal)
    expect(measureRetrieval(reduced.snapshot, reference).recall).toBe(0.5)
  } finally {
    f.store.close()
  }
})

test('a corpus change while query embedding is pending makes retrieval unavailable', async () => {
  const f = fixture()
  try {
    f.provider.embed = async () => {
      f.store.delete('vectors:44', 'projects/repo-44/sources/c')
      return [1, 0]
    }
    const result = await f.index.searchWithSnapshot(
      '44',
      'query',
      new AbortController().signal,
    )
    expect(result.pages).toEqual([])
    expect(result.snapshot.coverage.status).toBe('unavailable')
    expect(result.snapshot.corpusSnapshotDigest).toBeNull()
  } finally {
    f.store.close()
  }
})

test('a write between paged vector reads cannot produce a mixed corpus identity', async () => {
  const f = fixture()
  try {
    const originalPage = f.store.page.bind(f.store)
    let mutated = false
    f.store.page = (...args) => {
      const rows = originalPage(...args)
      if (!mutated && args[0] === 'vectors:44') {
        mutated = true
        f.store.delete('vectors:44', 'projects/repo-44/sources/c')
      }
      return rows
    }
    const result = await f.index.searchWithSnapshot(
      '44',
      'query',
      new AbortController().signal,
    )
    expect(result.snapshot.coverage.status).toBe('unavailable')
    expect(result.snapshot.corpusSnapshotDigest).toBeNull()
  } finally {
    f.store.close()
  }
})

test('file changes during injection invalidate coverage instead of claiming an empty successful search', async () => {
  const f = fixture()
  try {
    f.wiki.read = async (id) => {
      if (id.endsWith('/a')) return { ...f.pages.get(id)!, digest: 'changed' }
      return f.pages.get(id) ?? null
    }
    const result = await f.index.searchWithSnapshot(
      '44',
      'query',
      new AbortController().signal,
    )
    expect(result.snapshot.coverage.status).toBe('unavailable')
    expect(result.snapshot.corpusSnapshotDigest).toBeNull()
    expect(result.pages).toEqual([])
  } finally {
    f.store.close()
  }
})

test('current corpus validation detects changes to nonreturned files without embedding a query', async () => {
  const f = fixture(1)
  try {
    const signal = new AbortController().signal
    const result = await f.index.searchWithSnapshot('44', 'query', signal)
    const current = await f.index.currentCorpus('44', signal)
    expect(current.corpusSnapshotDigest).toBe(
      result.snapshot.corpusSnapshotDigest,
    )
    expect(current.coverage.status).toBe('complete')
    f.pages.set('projects/repo-44/sources/c', {
      ...f.pages.get('projects/repo-44/sources/c')!,
      digest: 'external',
    })
    expect((await f.index.currentCorpus('44', signal)).coverage.status).toBe(
      'unavailable',
    )
  } finally {
    f.store.close()
  }
})
test('generation and index model change corpus identity while frozen metrics retain their capture', async () => {
  const f = fixture()
  try {
    const signal = new AbortController().signal
    const captured = await f.index.searchWithSnapshot('44', 'query', signal)
    const reference = {
      repoId: '44',
      queryDigest: captured.snapshot.queryDigest,
      corpusSnapshotDigest: captured.snapshot.corpusSnapshotDigest!,
      baselineSha: null,
      referenceVersion: 'gold',
      complete: true,
      expectedPageIds: captured.pages.map((page) => page.id),
    }
    const before = measureRetrieval(captured.snapshot, reference)
    const pageId = 'projects/repo-44/sources/c'
    f.store.put('vectors:44', pageId, {
      id: pageId,
      digest: 'c',
      model: 'm1',
      generation: 2,
      vector: [0, 1],
    })
    const changed = await f.index.currentCorpus('44', signal)
    expect(changed.corpusSnapshotDigest).not.toBe(
      captured.snapshot.corpusSnapshotDigest,
    )
    expect(measureRetrieval(captured.snapshot, reference)).toEqual(before)
    f.provider.model = 'm2'
    expect(
      (await f.index.currentCorpus('44', signal)).corpusSnapshotDigest,
    ).not.toBe(changed.corpusSnapshotDigest)
  } finally {
    f.store.close()
  }
})
test('a real empty injected result over a nonempty corpus has zero recall and null precision', async () => {
  const f = fixture(0)
  try {
    const result = await f.index.searchWithSnapshot(
      '44',
      'query',
      new AbortController().signal,
    )
    expect(result.pages).toEqual([])
    expect(result.snapshot.coverage.status).toBe('complete')
    expect(
      measureRetrieval(result.snapshot, {
        repoId: '44',
        queryDigest: result.snapshot.queryDigest,
        corpusSnapshotDigest: result.snapshot.corpusSnapshotDigest!,
        baselineSha: null,
        referenceVersion: 'gold',
        complete: true,
        expectedPageIds: ['projects/repo-44/sources/a'],
      }),
    ).toMatchObject({ precision: null, recall: 0 })
  } finally {
    f.store.close()
  }
})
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
    expect(Buffer.byteLength(JSON.stringify(result.pages))).toBeLessThanOrEqual(
      400,
    )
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
    (await index.search('44', 'query', new AbortController().signal))[0]?.body,
  ).toBe('new')
  expect(
    await index.search('45', 'query', new AbortController().signal),
  ).toEqual([])
  store.close()
})
