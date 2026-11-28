import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { Wiki } from '../src/wiki/provider.ts'

test('two administrators cannot overwrite one conflict decision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-decisions-'))
  const store = new SqliteStore(':memory:')
  const wiki = new Wiki(root, store, {
    maxBytes: 4096,
    pageSize: 8,
    exclusive: true,
  })
  try {
    const id = 'projects/repo-44/sources/a'
    await wiki.write(id, 'A', 'current')
    const current = (await wiki.read(id))!
    const candidate = await wiki.writeIfRevision(
      id,
      'stale',
      'A',
      'candidate',
      'candidate',
    )
    if (candidate.kind !== 'conflict') throw Error('Expected conflict')
    const outcomes = await Promise.allSettled([
      wiki.resolveConflict(
        '44',
        candidate.candidateId,
        { kind: 'accept' },
        current.digest,
        'first',
      ),
      wiki.resolveConflict(
        '44',
        candidate.candidateId,
        { kind: 'merge', text: '# A\n\nsecond\n' },
        current.digest,
        'second',
      ),
    ])
    expect(
      outcomes.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1)
    expect((await wiki.read(id))!.body).toBe('candidate')
  } finally {
    await wiki.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('external-edit mode adopts only the selected bytes already saved by the operator', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-adopt-'))
  const store = new SqliteStore(':memory:')
  const wiki = new Wiki(root, store, {
    maxBytes: 4096,
    pageSize: 8,
    exclusive: false,
  })
  try {
    const id = 'projects/repo-44/sources/a'
    await wiki.write(id, 'A', 'old')
    const old = (await wiki.read(id))!
    const result = await wiki.writeIfRevision(
      id,
      old.digest,
      'A',
      'selected',
      'replace',
    )
    if (result.kind !== 'conflict') throw Error('Expected conflict')
    await expect(
      wiki.resolveConflict(
        '44',
        result.candidateId,
        { kind: 'accept' },
        old.digest,
        'adopt',
      ),
    ).rejects.toThrow('externally')
    const candidate = await wiki.candidate('44', result.candidateId)
    await writeFile(join(root, 'wiki', id + '.md'), candidate.text)
    const saved = (await wiki.read(id))!
    await wiki.resolveConflict(
      '44',
      result.candidateId,
      { kind: 'accept' },
      saved.digest,
      'adopt',
    )
    expect((await wiki.read(id))!.body).toBe('selected')
  } finally {
    await wiki.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
