import { test, expect } from 'vitest'
import { verifyPull } from '../src/github/delivery.ts'
import { GitHubApi } from '../src/github/api.ts'
import { createServer } from 'node:http'
import { once } from 'node:events'

test('a dropped PR read is a typed network failure', async () => {
  const server = createServer((req) => req.socket.destroy())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Expected TCP')
    const api = new GitHubApi(
      'http://127.0.0.1:' + address.port,
      async () => 'fixture',
      1024,
    )
    await expect(
      api.request('/repos/o/r/pulls/1', new AbortController().signal),
    ).rejects.toMatchObject({ code: 'LYLFLOW_GITHUB_NETWORK' })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
test('merge evidence must belong to the recorded repository and refs', () => {
  const task = {
    repoId: '44',
    repository: 'o/r',
    branch: 'main',
    head: 'lylflow/abc',
    verifiedHeadSha: 'b'.repeat(40),
  }
  const pr = {
    number: 1,
    merged: true,
    merge_commit_sha: 'a'.repeat(40),
    state: 'closed',
    head: { ref: 'lylflow/abc', repo: { id: 44 }, sha: 'b'.repeat(40) },
    base: { ref: 'main', repo: { id: 44 } },
  }
  expect(verifyPull(pr, task).merged).toBe(true)
  expect(() =>
    verifyPull({ ...pr, head: { ...pr.head, sha: 'c'.repeat(40) } }, task),
  ).toThrow()
  expect(() =>
    verifyPull({ ...pr, head: { ref: 'lylflow/abc', repo: { id: 45 } } }, task),
  ).toThrow()
})
