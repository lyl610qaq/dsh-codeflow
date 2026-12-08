import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  buildRetrievalSnapshot,
  buildDisclosureSnapshot,
  loadRetrievalReferences,
  measureRetrieval,
  listRetrievals,
  recordRetrieval,
  readRetrieval,
  RetrievalSnapshot,
  type RetrievalReference,
} from '../src/evaluation/retrieval.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { EvaluationPolicy } from '../src/evaluation/policy.ts'

const id = (key: string) => 'projects/repo-44/sources/' + key
function snapshot(keys = ['a', 'a', 'b']) {
  return buildRetrievalSnapshot({
    repoId: '44',
    query: '实际需求',
    model: 'embed-v1',
    topK: 3,
    baselineSha: 'commit-a',
    purpose: 'requirement',
    ranked: keys.map((key) => ({
      pageId: id(key),
      digest: key,
      generation: 1,
      score: 1,
    })),
    injected: keys.map((key) => ({
      pageId: id(key),
      digest: key,
      generation: 1,
      score: 1,
      title: key,
      body: '片段 ' + key,
      sources: [],
      truncated: false,
    })),
    coverage: { status: 'complete', reason: 'Actual injected pages' },
  })
}
function reference(value = snapshot()): RetrievalReference {
  return {
    repoId: '44',
    queryDigest: value.queryDigest,
    snapshotDigest: value.snapshotDigest,
    baselineSha: 'commit-a',
    referenceVersion: 'gold-1',
    expectedPageIds: [id('a'), id('c')],
    complete: true,
  }
}
test('precision and recall use deduplicated actual injected page IDs', () => {
  expect(measureRetrieval(snapshot(), reference())).toMatchObject({
    precision: 0.5,
    recall: 0.5,
  })
  const empty = snapshot([])
  expect(measureRetrieval(empty, reference(empty))).toMatchObject({
    precision: null,
    recall: 0,
  })
})
test('absent, incomplete, empty or differently versioned references yield no rates', () => {
  const value = snapshot()
  for (const ref of [
    undefined,
    { ...reference(), complete: false },
    { ...reference(), expectedPageIds: [] },
    { ...reference(), baselineSha: 'commit-b' },
    { ...reference(), queryDigest: 'other' },
    { ...reference(), snapshotDigest: 'other' },
    { ...reference(), repoId: '45' },
  ]) {
    const result = measureRetrieval(value, ref)
    expect(result.precision).toBeNull()
    expect(result.recall).toBeNull()
    expect(result.reason.length).toBeGreaterThan(0)
  }
})
test('snapshot identity is stable across capture IDs and changes with actual fragments', () => {
  const first = snapshot()
  const second = snapshot()
  expect(first.id).not.toBe(second.id)
  expect(first.snapshotDigest).toBe(second.snapshotDigest)
  expect(
    buildRetrievalSnapshot({
      ...first,
      injected: first.injected.map((page) => ({
        ...page,
        body: 'different',
      })),
    }).snapshotDigest,
  ).not.toBe(first.snapshotDigest)
  expect(
    RetrievalSnapshot.safeParse({
      ...first,
      query: 'changed after capture',
    }).success,
  ).toBe(false)
})
test('chunked captures reopen unchanged, are idempotent and stay scoped to project and task', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-retrievals-'))
  const path = join(root, 'records.sqlite')
  const policy = EvaluationPolicy.parse({
    inputBytes: 20000,
    traceCalls: 2,
  })
  let records = new SqliteStore(path, 1024)
  const scope = {
    repoId: '44',
    taskId: 'task-a',
    attemptId: 'attempt-1',
    phase: 'planning' as const,
  }
  const original = snapshot(['a'])
  const captured = buildRetrievalSnapshot({
    ...original,
    injected: original.injected.map((page) => ({
      ...page,
      body: '汉'.repeat(2000),
    })),
  })
  try {
    let store = new EvaluationStore(records, policy)
    const id = recordRetrieval(store, scope, captured)
    expect(recordRetrieval(store, scope, captured)).toBe(id)
    expect(listRetrievals(store, '44', 'task-a')).toHaveLength(1)
    expect(readRetrieval(store, '45', 'task-a', id)).toBeUndefined()
    expect(listRetrievals(store, '44', 'task-b')).toEqual([])
    records.close()
    records = new SqliteStore(path, 1024)
    store = new EvaluationStore(records, policy)
    expect(readRetrieval(store, '44', 'task-a', id)?.snapshot).toEqual(
      captured,
    )
    expect(() =>
      recordRetrieval(
        store,
        { ...scope, phase: 'implementing' },
        captured,
      ),
    ).toThrow(/different evidence/i)
    recordRetrieval(
      store,
      { ...scope, attemptId: 'attempt-2' },
      snapshot(['b']),
    )
    expect(() =>
      recordRetrieval(
        store,
        { ...scope, attemptId: 'attempt-3' },
        snapshot(['c']),
      ),
    ).toThrow(/limit/i)
    expect(listRetrievals(store, '44', 'task-a')).toHaveLength(2)
  } finally {
    records.close()
    await rm(root, { recursive: true, force: true })
  }
})
test('disclosure snapshot preserves actual returned lines and pinned snapshot identity', () => {
  const read = {
    pageId: id('a'),
    title: 'A',
    text: '实际行\n第二行',
    snapshotId: 'pin-1',
    sourceCommit: 'commit-a',
    startLine: 3,
    endLine: 4,
    truncated: true,
    sources: ['source-a'],
  }
  const result = buildDisclosureSnapshot(
    '44',
    'commit-a',
    { pageId: read.pageId, startLine: 3, lineCount: 2 },
    read,
    'full-page-digest',
  )
  expect(result.purpose).toBe('disclosure')
  expect(result.injected[0]).toMatchObject({
    body: read.text,
    truncated: true,
    sourceSnapshotId: 'pin-1',
    startLine: 3,
    endLine: 4,
  })
  expect(result.ranked).toHaveLength(0)
  expect(measureRetrieval(result)).toMatchObject({
    precision: null,
    recall: null,
  })
})
test('references are byte and entry bounded and reject foreign project page IDs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-references-'))
  const file = join(root, 'references.json')
  const policy = { referenceBytes: 4096, referenceEntries: 2 }
  try {
    await writeFile(file, JSON.stringify([reference()]))
    expect(
      await loadRetrievalReferences(
        file,
        '44',
        policy,
        AbortSignal.timeout(1000),
      ),
    ).toEqual([reference()])
    await writeFile(
      file,
      JSON.stringify([
        {
          ...reference(),
          expectedPageIds: ['projects/repo-45/sources/a'],
        },
      ]),
    )
    await expect(
      loadRetrievalReferences(
        file,
        '44',
        policy,
        AbortSignal.timeout(1000),
      ),
    ).rejects.toThrow(/project/i)
    await writeFile(
      file,
      JSON.stringify([reference(), reference(), reference()]),
    )
    await expect(
      loadRetrievalReferences(
        file,
        '44',
        policy,
        AbortSignal.timeout(1000),
      ),
    ).rejects.toThrow(/entries|reference/i)
    await writeFile(file, '汉'.repeat(1400))
    await expect(
      loadRetrievalReferences(
        file,
        '44',
        policy,
        AbortSignal.timeout(1000),
      ),
    ).rejects.toThrow(/byte|limit/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
