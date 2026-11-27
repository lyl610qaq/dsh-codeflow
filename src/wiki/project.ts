/** Immutable source revisions and project-owned compilation rules. */
import { mkdir, open, readFile, link, unlink } from 'node:fs/promises'
import { resolve, relative, sep, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { LylflowError } from '../error.ts'
export async function archive(
  root: string,
  repo: string,
  path: string,
  body: string,
): Promise<void> {
  if (!/^\d+$/.test(repo))
    throw new LylflowError('PROJECT', 'Invalid repository ID')
  const base = resolve(root, 'projects', 'repo-' + repo, 'raw')
  const target = resolve(base, path)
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
    if ((await readFile(target, 'utf8')) !== body)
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
): Promise<string> {
  const directory = resolve(root, 'projects', 'repo-' + repo)
  await mkdir(directory, { recursive: true })
  const defaults = {
    'schema.md':
      '# Wiki schema\n\nUse sources, components, concepts, decisions or changes pages. Include source revision citations. Link only within this project.\n',
    'purpose.md':
      '# Wiki purpose\n\nDescribe the repository structure, behavior and verified implementation decisions for future requirements.\n',
  }
  const rules: string[] = []
  for (const [name, body] of Object.entries(defaults)) {
    try {
      await import('node:fs/promises').then((fs) =>
        fs.writeFile(resolve(directory, name), body, { flag: 'wx' }),
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    rules.push(await readFile(resolve(directory, name), 'utf8'))
  }
  return rules.join('\n')
}
