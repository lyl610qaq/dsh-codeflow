import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { Wiki } from '../src/wiki/provider.ts'

test('conflicts deduplicate and require a fresh decision before resuming', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-provider-'))
  const store = new SqliteStore(':memory:')
  const wiki = new Wiki(root, store, {
    maxBytes: 4096,
    pageSize: 8,
    exclusive: true,
  })
  const id = 'projects/repo-44/sources/readme'
  try {
    await wiki.write(id, 'Title', 'original')
    const first = await wiki.read(id)
    await wiki.write(id, 'Title', 'human')
    const request = {
      kind: 'write-page' as const,
      operationId: 'write-1',
      id,
      expectedDigest: first!.digest,
      title: 'Title',
      text: 'candidate',
    }
    const conflict = await wiki.mutate(request, new AbortController().signal)
    expect(conflict.kind).toBe('conflict')
    expect(await wiki.mutate(request, new AbortController().signal)).toEqual(
      conflict,
    )
    if (conflict.kind !== 'conflict') throw Error('expected conflict')
    const current = await wiki.read(id)
    await wiki.resolveConflict(
      '44',
      conflict.candidateId,
      { kind: 'accept' },
      current!.digest,
      'resolve-1',
    )
    expect((await wiki.read(id))?.body).toBe('candidate')
    await wiki.resolveConflict(
      '44',
      conflict.candidateId,
      { kind: 'accept' },
      current!.digest,
      'resolve-1',
    )
    expect(wiki.conflicts('44', '', 8).items[0]?.state).toBe('accepted')
  } finally {
    await wiki.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
