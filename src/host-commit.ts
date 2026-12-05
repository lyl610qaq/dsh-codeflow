/** Host-owned candidate recording keeps linked Git metadata outside model write grants. */
import { mkdir, realpath, readFile } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { Git } from './git.ts'
import { LylflowError } from './error.ts'
import type { CommandPort, CheckProfile } from './verify.ts'

/** Record completed file edits without repository hooks; checks remain independently confined.
 * @param port - Host-managed process executor.
 * @param checkout - Assigned linked checkout.
 * @param repositoryRoot - Trusted source repository owning the linked checkout.
 * @param branch - Assigned candidate branch stored by the Host.
 * @param dataRoot - Host-owned state directory for an empty hooks directory.
 * @param checks - Time and output budgets.
 * @param message - Candidate commit description.
 * @param signal - Task cancellation.
 * @returns Candidate commit SHA for independent verification.
 */
export async function commitImplementation(
  port: CommandPort,
  checkout: string,
  repositoryRoot: string,
  branch: string,
  dataRoot: string,
  checks: CheckProfile,
  message: string,
  signal: AbortSignal,
): Promise<string> {
  const hooks = join(dataRoot, 'no-candidate-hooks')
  await mkdir(hooks, { recursive: true })
  const env = {
    GIT_CONFIG_COUNT: '0',
    GIT_TERMINAL_PROMPT: '0',
  }
  const scoped: CommandPort = {
    run(argv, cwd, abort, limits) {
      return port.run(
        [
          argv[0]!,
          '-c',
          'core.hooksPath=' + hooks,
          '-c',
          'core.fsmonitor=false',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'user.name=Lylflow',
          '-c',
          'user.email=lylflow@localhost',
          ...argv.slice(1),
        ],
        cwd,
        abort,
        limits,
        env,
      )
    },
  }
  const git = new Git(scoped, checkout, checks)
  if (
    (await realpath(
      await git.run(['rev-parse', '--show-toplevel'], signal),
    )) !== (await realpath(checkout))
  )
    throw new LylflowError(
      'WORKTREE_IDENTITY',
      'Candidate checkout identity changed',
    )
  const sourceGit = new Git(scoped, repositoryRoot, checks)
  const common = await git.run(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    signal,
  )
  const expected = await sourceGit.run(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    signal,
  )
  if ((await realpath(common)) !== (await realpath(expected)))
    throw new LylflowError(
      'WORKTREE_IDENTITY',
      'Candidate Git metadata belongs to another repository',
    )
  const admin = await realpath(
    await git.run(['rev-parse', '--absolute-git-dir'], signal),
  )
  const registeredRoot = await realpath(join(expected, 'worktrees'))
  const inside = relative(registeredRoot, admin)
  if (!inside || inside.startsWith('..') || isAbsolute(inside))
    throw new LylflowError(
      'WORKTREE_IDENTITY',
      'Unregistered candidate Git administration',
    )
  const registeredFile = (await readFile(join(admin, 'gitdir'), 'utf8')).trim()
  if (
    !inside ||
    inside.startsWith('..') ||
    isAbsolute(inside) ||
    resolve(registeredFile) !== resolve(checkout, '.git') ||
    (await git.run(['symbolic-ref', '--short', 'HEAD'], signal)) !== branch
  )
    throw new LylflowError(
      'WORKTREE_IDENTITY',
      'Candidate branch or linked Git administration changed',
    )
  const effective = await git.raw(
    ['config', '--null', '--includes', '--list'],
    signal,
  )
  const executableFilters = new Set(
    effective.split('\0').flatMap((entry) => {
      const match = /^filter\.(.*)\.(?:clean|process)\n[^\0]+/i.exec(entry)
      return match ? [match[1]!] : []
    }),
  )
  if (executableFilters.size) {
    const paths = (
      await git.raw(
        ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
        signal,
      )
    )
      .split('\0')
      .filter(Boolean)
    for (let i = 0; i < paths.length; i += 16) {
      const attrs = (
        await git.raw(
          ['check-attr', '-z', 'filter', '--', ...paths.slice(i, i + 16)],
          signal,
        )
      ).split('\0')
      for (let j = 2; j < attrs.length; j += 3)
        if (executableFilters.has(attrs[j]!))
          throw new LylflowError(
            'CANDIDATE_GIT_FILTER',
            'Host candidate recording does not execute assigned clean/process filters; remove the assignment or use a repository without executable filters',
          )
    }
  }
  if (await git.run(['status', '--porcelain'], signal)) {
    await git.run(['add', '--all', '--', '.'], signal)
    await git.run(['diff', '--cached', '--check'], signal)
    await git.run(['commit', '--no-gpg-sign', '-m', message], signal)
  }
  return git.run(['rev-parse', 'HEAD'], signal)
}
