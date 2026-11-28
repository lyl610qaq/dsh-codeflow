import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'
import manifest from '../package.json'

test('ships the pinned public knowledge client under the Lylflow module ID', async () => {
  expect(manifest.dependencies).toHaveProperty('@weibaohui/dsh-kb', '0.7.19')
  expect(manifest.dependencies).not.toHaveProperty('dsh-llm-wiki')
  const require = createRequire(import.meta.url)
  const source = await readFile(
    require.resolve('@weibaohui/dsh-kb/client'),
    'utf8',
  )
  const client = await readFile(
    new URL('../lib/client.js', import.meta.url),
    'utf8',
  )
  expect(source).toContain('__ModuleLoader__.load(')
  expect(client).toBe(
    source
      .replace(/\r\n/g, '\n')
      .replace('id: "@weibaohui/dsh-kb",', 'id: "dsh-lylflow",'),
  )
})
