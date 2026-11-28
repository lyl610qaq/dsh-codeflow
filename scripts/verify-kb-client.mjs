import { createRequire } from 'node:module'
import { mkdtemp, cp, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

const require = createRequire(import.meta.url)
const root = dirname(require.resolve('@weibaohui/dsh-kb/package.json'))
const temporary = await mkdtemp(join(tmpdir(), 'lylflow-client-check-'))
try {
  await cp(root, temporary, { recursive: true })
  execFileSync(process.execPath, ['scripts/build-client.mjs'], {
    cwd: temporary,
    stdio: 'pipe',
  })
  const expected = (
    await readFile(join(root, 'client/bundle.js'), 'utf8')
  ).replace(/\r\n/g, '\n')
  if (
    (await readFile(join(temporary, 'client/bundle.js'), 'utf8')).replace(
      /\r\n/g,
      '\n',
    ) !== expected
  )
    throw Error('Client bundle differs from patched source')
  const marker = 'window.__ModuleLoader__.load({\n  id: "@weibaohui/dsh-kb",'
  const built = await readFile(
    new URL('../lib/client.js', import.meta.url),
    'utf8',
  )
  if (
    built !==
    expected.replace(
      marker,
      'window.__ModuleLoader__.load({\n  id: "dsh-lylflow",',
    )
  )
    throw Error('Lylflow client differs from the fixed dependency')
  console.log('Patched source, upstream bundle and Lylflow bundle match')
} finally {
  await rm(temporary, { recursive: true, force: true })
}
