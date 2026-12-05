import { test, expect } from 'vitest'
import { WikiRefresh } from '../src/wiki/refresh.ts'
import { SqliteStore } from '../src/sqlite-store.ts'

test('refresh supervision persists failure, continues other projects and respects its schedule', async () => {
  const store = new SqliteStore(':memory:')
  let now = 1000
  const seen: string[] = []
  const refresh = new WikiRefresh(store, ['a', 'b'], 1000, {
    async refresh(id) {
      seen.push(id)
      if (id === 'a') throw Error('unreachable')
      return true
    },
    report() {},
    now: () => now,
  })
  const signal = new AbortController().signal
  try {
    expect(await refresh.runNext(signal)).toBe(true)
    expect(await refresh.runNext(signal)).toBe(true)
    expect(await refresh.runNext(signal)).toBe(false)
    expect(seen).toEqual(['a', 'b'])
    now += 1000
    await refresh.runNext(signal)
    expect(seen).toEqual(['a', 'b', 'a'])
  } finally {
    store.close()
  }
})

test('slow refreshes cannot repeatedly starve later repositories', async () => {
  const store = new SqliteStore(':memory:')
  let now = 1000
  const seen: string[] = []
  const refresh = new WikiRefresh(store, ['a', 'b'], 1000, {
    async refresh(project) {
      seen.push(project)
      now += 1500
      return true
    },
    report() {},
    now: () => now,
  })
  try {
    await refresh.runNext(new AbortController().signal)
    await refresh.runNext(new AbortController().signal)
    expect(seen).toEqual(['a', 'b'])
  } finally {
    store.close()
  }
})

test('cancellation before refresh completion does not record a successful poll', async () => {
  const store = new SqliteStore(':memory:')
  const controller = new AbortController()
  const refresh = new WikiRefresh(store, ['a'], 1000, {
    async refresh() {
      controller.abort(new Error('stopping'))
      return true
    },
    report() {},
    now: () => 1000,
  })
  try {
    await expect(refresh.runNext(controller.signal)).rejects.toThrow('stopping')
    expect(store.count('wiki-refresh')).toBe(0)
  } finally {
    store.close()
  }
})
