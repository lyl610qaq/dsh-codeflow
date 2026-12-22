import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { Wiki } from '../src/wiki/provider.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { WikiSnapshots } from '../src/wiki/snapshots.ts'
import { DisclosurePage } from '../src/wiki/disclosure.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import { z } from 'zod'

test('failed publication retains old complete immutable snapshot and retries safely', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wiki-snapshots-'))
  const store = new SqliteStore(':memory:')
  const wiki = new Wiki(root, store, {
    maxBytes: 100000,
    pageSize: 20,
    exclusive: false,
  })
  const snapshots = new WikiSnapshots(
    wiki,
    ConfigSchema.parse(example).wikiDisclosure,
  )
  const page = DisclosurePage.parse({
    pageId: 'projects/repo-44/concepts/project-overview',
    title: 'Overview',
    level: 0,
    body: 'Old content\n',
    sources: [],
    children: [],
  })
  try {
    store.put('github-snapshot-targets', '44', {
      generation: 2,
      id: 'next',
      commit: 'c'.repeat(40),
    })
    await expect(
      snapshots.publish(
        '44',
        'a'.repeat(40),
        [page],
        new AbortController().signal,
        undefined,
        { taskId: 'stale', previousSnapshotId: null, generation: 1 },
      ),
    ).rejects.toThrow(/superseded/)
    expect(snapshots.active('44')).toBeUndefined()
    const old = await snapshots.publish(
      '44',
      'a'.repeat(40),
      [page],
      new AbortController().signal,
    )
    const write = wiki.writeIfRevision.bind(wiki)
    wiki.writeIfRevision = async () => {
      throw new Error('injected interruption')
    }
    await expect(
      snapshots.publish(
        '44',
        'b'.repeat(40),
        [{ ...page, body: 'New content\n' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow('interruption')
    expect(snapshots.active('44')?.snapshotId).toBe(old.snapshotId)
    expect((await snapshots.page(old.snapshotId, page.pageId)).body).toBe(
      'Old content\n',
    )
    wiki.writeIfRevision = write
    const current = await snapshots.publish(
      '44',
      'b'.repeat(40),
      [{ ...page, body: 'New content\n' }],
      new AbortController().signal,
    )
    expect(current.snapshotId).not.toBe(old.snapshotId)
    expect((await snapshots.page(old.snapshotId, page.pageId)).body).toBe(
      'Old content\n',
    )
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('restores ownership after an interrupted checkpoint and removes obsolete projected evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wiki-recover-'))
  const store = new SqliteStore(':memory:')
  const wiki = new Wiki(root, store, {
    maxBytes: 100000,
    pageSize: 20,
    exclusive: false,
  })
  const snapshots = new WikiSnapshots(
    wiki,
    ConfigSchema.parse(example).wikiDisclosure,
  )
  const overview = DisclosurePage.parse({
    pageId: 'projects/repo-44/concepts/project-overview',
    title: 'Overview',
    level: 0,
    body: 'Original\n',
    sources: [],
    children: [],
  })
  const evidence = DisclosurePage.parse({
    ...overview,
    pageId: 'projects/repo-44/sources/old',
    title: 'Evidence',
    level: 2,
  })
  const signal = new AbortController().signal
  try {
    const first = await snapshots.publish(
      '44',
      'a'.repeat(40),
      [overview, evidence],
      signal,
    )
    store.delete('managed-pages', overview.pageId)
    store.put('wiki-projection', '44', true)
    await wiki.recover()
    await snapshots.publish('44', 'a'.repeat(40), [overview, evidence], signal)
    expect(store.get('managed-pages', overview.pageId, z.string())).toBeTruthy()
    const latest = await snapshots.publish(
      '44',
      'b'.repeat(40),
      [{ ...overview, body: 'Updated\n' }],
      signal,
    )
    expect(latest.snapshotId).not.toBe(first.snapshotId)
    expect(await wiki.read(evidence.pageId)).toBeNull()
    expect((await snapshots.page(first.snapshotId, evidence.pageId)).body).toBe(
      'Original\n',
    )
  } finally {
    await wiki.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
