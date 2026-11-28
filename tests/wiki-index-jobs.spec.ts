import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { IndexJobs } from '../src/wiki/index-jobs.ts'

test('failed indexing stays durable and restarts at its generation', async () => {
  const store = new SqliteStore(':memory:')
  const page = {
    repo: '44',
    id: 'projects/repo-44/sources/a',
    digest: 'new',
    generation: 2,
  }
  store.put('wiki-index', page.id, page)
  let fail = true
  const index = {
    async index() {
      if (fail) throw Error('offline')
      return true
    },
  }
  try {
    const jobs = new IndexJobs(store, index, 1, 10000)
    await jobs.runNext(new AbortController().signal)
    expect(store.page('wiki-index', '', 1, store.maxRecordBytes)).toHaveLength(
      1,
    )
    fail = false
    const restarted = new IndexJobs(store, index, 1, 0)
    await restarted.runNext(new AbortController().signal)
    expect(store.page('wiki-index', '', 1, store.maxRecordBytes)).toHaveLength(
      0,
    )
  } finally {
    store.close()
  }
})
