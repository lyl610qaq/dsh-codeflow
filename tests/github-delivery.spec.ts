import { test, expect } from 'vitest'
import { verifyPull } from '../src/github/delivery.ts'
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
