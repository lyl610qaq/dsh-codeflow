import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
// Upstream ships JavaScript without declarations.
import { EliKb } from 'dsh-eli-mode/lib/kb.js'
test('Eli stores project page IDs and returns linked entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-eli-'))
  try {
    const kb = new EliKb(root)
    await kb.init()
    await kb.write('projects/repo-44/concepts/one', 'One', 'Concept one')
    await kb.write(
      'projects/repo-44/sources/doc',
      'Doc',
      '[[projects/repo-44/concepts/one]]',
    )
    expect(
      (await kb.read('projects/repo-44/sources/doc')).links,
    ).toContainEqual({ id: 'projects/repo-44/concepts/one', title: 'One' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
