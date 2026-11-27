import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { createIntake } from '../src/intake.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})
const input = {
  sourceProjectId: '44',
  externalRequirementId: '7',
  revision: '1',
  deliveryKey: 'd1',
  title: 'feature',
  body: 'add feature',
  sourceUrl: 'https://github.com/o/r/issues/7',
}
test('durable identities survive concurrent delivery, reopen and route changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lylflow-'))
  roots.push(root)
  const path = join(root, 'state.sqlite')
  const store = new SqliteStore(path)
  const routes = [
    {
      sourceId: 'a',
      projectId: '44',
      repoId: '44',
      repository: 'o/r',
      branch: 'main',
    },
    {
      sourceId: 'b',
      projectId: '44',
      repoId: '44',
      repository: 'o/r',
      branch: 'main',
    },
  ]
  const intake = createIntake(store, routes, {
    maxRequests: 2,
    maxInputBytes: 8192,
    maxRecordBytes: 4096,
  })
  const a = intake.register('a', async () => input)
  const [one, two] = await Promise.all([a.submit(input), a.submit(input)])
  expect(two.taskId).toBe(one.taskId)
  expect(
    (await intake.register('b', async () => input).submit(input)).taskId,
  ).not.toBe(one.taskId)
  await a.close()
  await expect(a.submit(input)).rejects.toMatchObject({
    code: 'LYLFLOW_SOURCE_CLOSED',
  })
  store.close()
  const reopened = new SqliteStore(path)
  const next = createIntake(reopened, [{ ...routes[0]!, branch: 'next' }], {
    maxRequests: 2,
    maxInputBytes: 8192,
    maxRecordBytes: 4096,
  })
  const receipt = await next.register('a', async () => input).submit(input)
  expect(receipt.taskId).toBe(one.taskId)
  expect(reopened.task(one.taskId!)?.target.branch).toBe('main')
  expect(reopened.pendingIds(1)).toHaveLength(1)
  reopened.close()
})
test('unmapped and oversized requirements never become tasks', async () => {
  const store = new SqliteStore(':memory:')
  const source = createIntake(store, [], {
    maxRequests: 1,
    maxInputBytes: 512,
    maxRecordBytes: 256,
  }).register('a', async () => input)
  expect((await source.submit(input)).kind).toBe('unmapped')
  await expect(
    source.submit({ ...input, body: 'x'.repeat(1024) }),
  ).rejects.toMatchObject({ code: 'LYLFLOW_LIMIT' })
  store.close()
})
