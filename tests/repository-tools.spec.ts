import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, expect } from 'vitest'
import { readRepository } from '../src/repository-context.ts'
test('discovers Maven and Java while excluding generated and deployment files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-java-'))
  try {
    await mkdir(join(root, 'src'))
    await mkdir(join(root, 'target'))
    await writeFile(join(root, 'pom.xml'), '<project/>')
    await writeFile(join(root, 'src/App.java'), 'class App {}')
    await writeFile(join(root, 'target/Generated.java'), 'class Generated {}')
    await writeFile(join(root, 'src/application.properties'), 'password=secret')
    const result = await readRepository(root, '.', 'structure', {
      maxFiles: 20,
      maxBytes: 10000,
    })
    expect(result.files.map((file) => file.path).sort()).toEqual([
      'pom.xml',
      'src/App.java',
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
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
