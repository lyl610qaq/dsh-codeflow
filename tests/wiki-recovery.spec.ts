import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { z } from 'zod'
import { SqliteStore } from '../src/sqlite-store.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { digest } from '../src/ids.ts'

test('recovery keeps an external edit and candidate without stopping other projects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-recovery-'))
  const store = new SqliteStore(':memory:')
  const wiki = new Wiki(root, store, {
    maxBytes: 4096,
    pageSize: 2,
    exclusive: true,
  })
  const id = 'projects/repo-44/sources/a'
  try {
    await wiki.write(id, 'A', 'old')
    const old = (await wiki.read(id))!
    const text = '# A\n\ninterrupted\n'
    store.put('wiki-pending', id, {
      expected: old.digest,
      text,
      operationId: 'recovery',
      requestDigest: 'input',
      metadata: {
        id,
        title: 'A',
        digest: digest(text),
        bytes: Buffer.byteLength(text),
        links: [],
        generation: 2,
      },
    })
    store.put('pages:44', id, {
      id,
      title: 'A',
      digest: digest(text),
      bytes: Buffer.byteLength(text),
      links: [],
      generation: 2,
      pending: true,
    })
    await writeFile(join(root, 'wiki', id + '.md'), '# A\n\nexternal edit\n')
    await wiki.recover()
    expect((await wiki.read(id))?.body).toBe('external edit')
    const candidate = wiki.conflicts('44', '', 2).items[0]!
    expect((await wiki.candidate('44', candidate.candidateId)).text).toBe(text)
    await expect(
      wiki.write('projects/repo-45/sources/b', 'B', 'available'),
    ).resolves.toContain('repo-45')
    expect(store.get('wiki-pending', id, z.unknown())).toBeUndefined()
    await wiki.resolveConflict(
      '44',
      candidate.candidateId,
      { kind: 'reject', reason: 'Keep external edit' },
      (await wiki.read(id))!.digest,
      'reject',
    )
    expect(wiki.listPage('44', '', 2).items[0]?.digest).toBe(
      (await wiki.read(id))?.digest,
    )
  } finally {
    await wiki.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('failed trash persistence rolls back deletion intent before crash recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-delete-atomic-'))
  const store = new SqliteStore(':memory:')
  const wiki = new Wiki(root, store, {
    maxBytes: 4096,
    pageSize: 2,
    exclusive: true,
  })
  const id = 'projects/repo-44/sources/a'
  const put = store.put.bind(store)
  try {
    await wiki.write(id, 'A', 'retain this page')
    store.put = (collection, key, value) => {
      if (collection === 'wiki-trash:44') throw Error('disk quota')
      put(collection, key, value)
    }
    await expect(wiki.remove(id)).rejects.toThrow('disk quota')
    store.put = put
    await wiki.recover()
    expect((await wiki.read(id))?.body).toBe('retain this page')
    expect(store.get('wiki-deleting', id, z.unknown())).toBeUndefined()
  } finally {
    store.put = put
    await wiki.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('cancelled queued mutation never publishes its page', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-cancel-write-'))
  const store = new SqliteStore(':memory:')
  const wiki = new Wiki(root, store, {
    maxBytes: 4096,
    pageSize: 2,
    exclusive: true,
  })
  const controller = new AbortController()
  controller.abort()
  try {
    await expect(
      wiki.mutate(
        {
          kind: 'write-page',
          operationId: 'cancelled',
          id: 'projects/repo-44/sources/a',
          expectedDigest: null,
          title: 'A',
          text: 'cancelled',
        },
        controller.signal,
      ),
    ).rejects.toThrow()
    expect(await wiki.read('projects/repo-44/sources/a')).toBeNull()
  } finally {
    await wiki.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
