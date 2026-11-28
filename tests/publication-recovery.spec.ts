import { expect, test } from 'vitest'
import { publishDraft } from '../src/github/delivery.ts'
test('lost PR response reconciles the existing PR before any push', async () => {
  let pushes = 0
  const pr = {
    number: 7,
    state: 'open',
    head: { ref: 'lylflow/a', repo: { id: 44 }, sha: 'b'.repeat(40) },
    base: { ref: 'main', repo: { id: 44 } },
  }
  const api = {
    async request() {
      return [pr]
    },
  }
  const result = await publishDraft(
    api,
    async () => {
      pushes++
    },
    {
      repoId: '44',
      repository: 'o/r',
      head: 'lylflow/a',
      verifiedHeadSha: 'b'.repeat(40),
      branch: 'main',
      title: 'A',
      body: 'B',
    },
    new AbortController().signal,
  )
  expect(result.number).toBe(7)
  expect(pushes).toBe(0)
})
