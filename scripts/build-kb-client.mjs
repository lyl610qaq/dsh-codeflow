import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const source = (
  await readFile(require.resolve('@weibaohui/dsh-kb/client'), 'utf8')
).replace(/\r\n/g, '\n')
const marker = 'window.__ModuleLoader__.load({\n  id: "@weibaohui/dsh-kb",'
if (source.split(marker).length !== 2)
  throw Error('Unexpected dsh-kb module registration')
const result = source.replace(
  marker,
  'window.__ModuleLoader__.load({\n  id: "dsh-lylflow",',
)
await mkdir(new URL('../lib/', import.meta.url), { recursive: true })
await writeFile(new URL('../lib/client.js', import.meta.url), result)
