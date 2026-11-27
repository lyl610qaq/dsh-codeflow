import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, expect } from 'vitest'
import { readRepository } from '../src/repository-context.ts'
test('reads scoped conventions with citations and rejects escaping the checkout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-code-'))
  try {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'AGENTS.md'), 'Use ESM imports')
    await writeFile(
      join(root, 'src', 'index.ts'),
      'export const name = "plugin"\n',
    )
    const result = await readRepository(root, 'src', 'conventions', {
      maxFiles: 10,
      maxBytes: 2048,
    })
    expect(
      result.files.some(
        (file) => file.path === 'AGENTS.md' && file.text.includes('ESM'),
      ),
    ).toBe(true)
    await expect(
      readRepository(root, '../outside', 'structure', {
        maxFiles: 10,
        maxBytes: 2048,
      }),
    ).rejects.toMatchObject({ code: 'LYLFLOW_OUTSIDE_CHECKOUT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
