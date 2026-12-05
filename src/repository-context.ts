/** Bounded checkout inspection with realpath containment and cited source lines. */
import { open, realpath, readdir, stat } from 'node:fs/promises'
import { relative, resolve, sep, dirname } from 'node:path'
import { LylflowError } from './error.ts'
export async function checkoutPath(
  root: string,
  path: string,
): Promise<string> {
  const base = await realpath(root)
  const requested = resolve(base, path)
  const lexical = relative(base, requested)
  if (
    lexical === '..' ||
    lexical.startsWith('..' + sep) ||
    /^[A-Za-z]:/.test(lexical)
  )
    throw new LylflowError('OUTSIDE_CHECKOUT', 'Path leaves the checkout')
  const candidate = await realpath(requested)
  const rel = relative(base, candidate)
  if (
    rel === '..' ||
    rel.startsWith('..' + sep) ||
    resolve(candidate) === sep ||
    /^[A-Za-z]:/.test(rel)
  )
    throw new LylflowError('OUTSIDE_CHECKOUT', 'Path leaves the checkout')
  return candidate
}
export async function readRepository(
  root: string,
  path: string,
  kind: 'structure' | 'conventions',
  limits: { maxFiles: number; maxBytes: number },
) {
  const base = await realpath(root)
  const target = await checkoutPath(base, path)
  const files: {
    path: string
    startLine: number
    endLine: number
    text: string
    role: string
  }[] = []
  let remaining = limits.maxBytes
  let truncated = false
  async function read(path: string, role: string) {
    if (files.length >= limits.maxFiles || remaining <= 0) {
      truncated = true
      return
    }
    const safe = await checkoutPath(base, path)
    const info = await stat(safe)
    if (!info.isFile()) return
    const handle = await open(safe, 'r')
    try {
      const bytes = Buffer.alloc(Math.min(info.size, remaining))
      const result = await handle.read(bytes, 0, bytes.length, 0)
      const text = bytes.subarray(0, result.bytesRead).toString('utf8')
      remaining -= result.bytesRead
      truncated ||= info.size > result.bytesRead
      files.push({
        path: relative(base, safe).replaceAll('\\', '/'),
        startLine: 1,
        endLine: text.split('\n').length,
        text,
        role,
      })
    } finally {
      await handle.close()
    }
  }
  if (kind === 'conventions') {
    let current = (await stat(target)).isDirectory() ? target : dirname(target)
    const dirs: string[] = []
    for (;;) {
      dirs.unshift(current)
      if (current === base) break
      current = dirname(current)
    }
    for (const dir of dirs) {
      for (const item of await readdir(dir, { withFileTypes: true })) {
        if (
          item.isFile() &&
          [
            'AGENTS.md',
            'package.json',
            'pom.xml',
            'tsconfig.json',
            'eslint.config.js',
            '.editorconfig',
          ].includes(item.name)
        )
          await read(resolve(dir, item.name), 'explicit')
      }
    }
  }
  const queue = [target]
  while (queue.length && files.length < limits.maxFiles && remaining > 0) {
    const directory = queue.shift()!
    if (!(await stat(directory)).isDirectory()) {
      await read(directory, 'example')
      continue
    }
    const handle = await import('node:fs/promises').then((fs) =>
      fs.opendir(directory),
    )
    try {
      for await (const entry of handle) {
        if (
          entry.name.startsWith('.') ||
          [
            'node_modules',
            'lib',
            'dist',
            'vendor',
            'target',
            'data',
            'config',
          ].includes(entry.name) ||
          entry.isSymbolicLink()
        )
          continue
        const child = resolve(directory, entry.name)
        if (entry.isDirectory()) {
          if (queue.length < limits.maxFiles) queue.push(child)
          else truncated = true
        } else if (
          /\.(?:tsx?|jsx?|json|ya?ml|md|java|xml|sql|html|css)$/.test(
            entry.name,
          )
        )
          await read(child, kind === 'structure' ? 'structure' : 'example')
        if (files.length >= limits.maxFiles || remaining <= 0) {
          truncated = true
          break
        }
      }
    } catch (error) {
      throw new LylflowError('READ', 'Could not inspect checkout', {
        cause: error,
      })
    }
  }
  return { kind, files, truncated }
}
