/** Immutable source revisions and project-owned compilation rules. */
import { mkdir, open, link, unlink } from 'node:fs/promises'
import { resolve, relative, sep, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { LylflowError } from '../error.ts'
import { resolveProjectPath } from './layout.ts'
export async function archive(
  root: string,
  repo: string,
  path: string,
  body: string,
): Promise<void> {
  if (!/^\d+$/.test(repo))
    throw new LylflowError('PROJECT', 'Invalid repository ID')
  const base = resolve(root, 'projects', 'repo-' + repo, 'raw')
  const target = await resolveProjectPath(
    {
      repoId: repo,
      root: resolve(base, '..'),
      raw: base,
      wiki: resolve(base, '../wiki'),
      version: 2,
      migrating: false,
    },
    'raw',
    path,
  )
  if (
    relative(base, target).startsWith('..' + sep) ||
    relative(base, target) === '..'
  )
    throw new LylflowError('OUTSIDE_CHECKOUT', 'Source revision leaves project')
  await mkdir(dirname(target), { recursive: true })
  const temporary = target + '.' + randomUUID() + '.tmp'
  const file = await open(temporary, 'wx')
  try {
    await file.writeFile(body)
    await file.sync()
  } finally {
    await file.close()
  }
  try {
    await link(temporary, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const existing = await open(target, 'r')
    let text
    try {
      const buffer = Buffer.alloc(Buffer.byteLength(body) + 1)
      const result = await existing.read(buffer, 0, buffer.length, 0)
      text = buffer.subarray(0, result.bytesRead).toString('utf8')
    } finally {
      await existing.close()
    }
    if (text !== body)
      throw new LylflowError(
        'SOURCE_CONFLICT',
        'Immutable source revision already has different content',
      )
  } finally {
    await unlink(temporary)
  }
}
export async function projectRules(
  root: string,
  repo: string,
  maxBytes: number,
): Promise<string> {
  const directory = resolve(root, 'projects', 'repo-' + repo)
  const defaults = {
    'schema.md':
      '# Wiki schema\n\nUse sources, components, concepts, decisions or changes pages. Include source revision citations. Link only within this project.\n',
    'purpose.md':
      '# Wiki purpose\n\nDescribe the repository structure, behavior and verified implementation decisions for future requirements.\n',
  }
  const rules: string[] = []
  for (const [name, body] of Object.entries(defaults)) {
    const path = await resolveProjectPath(
      {
        repoId: repo,
        root: directory,
        raw: resolve(directory, 'raw'),
        wiki: resolve(directory, 'wiki'),
        version: 2,
        migrating: false,
      },
      'root',
      name,
    )
    await mkdir(dirname(path), { recursive: true })
    try {
      await import('node:fs/promises').then((fs) =>
        fs.writeFile(path, body, { flag: 'wx' }),
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const file = await open(
      await resolveProjectPath(
        {
          repoId: repo,
          root: directory,
          raw: resolve(directory, 'raw'),
          wiki: resolve(directory, 'wiki'),
          version: 2,
          migrating: false,
        },
        'root',
        name,
      ),
      'r',
    )
    try {
      const buffer = Buffer.alloc(maxBytes + 1)
      const result = await file.read(buffer, 0, buffer.length, 0)
      if (result.bytesRead > maxBytes)
        throw new LylflowError(
          'LIMIT',
          'Project rules exceed the context budget',
        )
      rules.push(buffer.subarray(0, result.bytesRead).toString('utf8'))
    } finally {
      await file.close()
    }
  }
  if (Buffer.byteLength(rules.join('\n')) > maxBytes)
    throw new LylflowError(
      'LIMIT',
      'Combined project rules exceed the context budget',
    )
  return rules.join('\n')
}
