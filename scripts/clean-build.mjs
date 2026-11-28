/** Remove only this package's reproducible output before emitting artifacts. */
import { rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = resolve(root, 'lib')
if (dirname(output) !== resolve(root))
  throw Error('Build output leaves package root')
await rm(output, { recursive: true, force: true })
