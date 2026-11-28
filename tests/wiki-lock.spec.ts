import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { acquireRootLocks } from '../src/wiki/root-lock.ts'

test('shared roots reject another owner and release partial acquisitions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-lock-'))
  const signal = new AbortController().signal
  const roots = { dataRoot: join(root, 'data'), wikiRoot: join(root, 'wiki') }
  const first = await acquireRootLocks(roots, signal)
  try {
    await expect(
      acquireRootLocks({ ...roots, wikiRoot: join(root, 'other') }, signal),
    ).rejects.toThrow()
    await expect(
      acquireRootLocks({ ...roots, dataRoot: join(root, 'partial') }, signal),
    ).rejects.toThrow()
    const other = await acquireRootLocks(
      { dataRoot: join(root, 'partial'), wikiRoot: join(root, 'partial') },
      signal,
    )
    await other.close()
    await first.close()
    const again = await acquireRootLocks(roots, signal)
    await again.close()
  } finally {
    await first.close()
    await rm(root, { recursive: true, force: true })
  }
})
