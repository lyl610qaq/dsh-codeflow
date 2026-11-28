import { expect, test } from 'vitest'
import { ProjectWriteQueue } from '../src/wiki/write-queue.ts'

test('serializes a project, admits another project and drains on close', async () => {
  const queue = new ProjectWriteQueue(1)
  const signal = new AbortController().signal
  const barrier = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const first = queue.run('44', signal, async () => {
    entered.resolve()
    await barrier.promise
  })
  await entered.promise
  await expect(queue.run('44', signal, async () => 2)).rejects.toThrow(
    'capacity',
  )
  expect(await queue.run('45', signal, async () => 3)).toBe(3)
  const closing = queue.close()
  await expect(queue.run('45', signal, async () => 4)).rejects.toThrow(
    'closing',
  )
  barrier.resolve()
  await first
  await closing
})
