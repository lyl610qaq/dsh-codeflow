/** Isolated Host Git transport does not execute checkout-owned hooks or config. */
import { mkdir, writeFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { CommandPort } from '../verify.ts'
import type { Config } from '../config.ts'
import { LylflowError } from '../error.ts'
export async function pushCandidate(
  port: CommandPort,
  config: Config,
  repo: Config['repositories'][number],
  commit: string,
  head: string,
  token: () => Promise<string>,
  signal: AbortSignal,
) {
  const root = join(config.dataRoot, 'transport')
  await mkdir(root, { recursive: true })
  const empty = join(root, 'empty-config')
  await writeFile(empty, '')
  const directory = join(root, head.replaceAll('/', '-') + '.git')
  const env = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: empty,
    GIT_CONFIG_GLOBAL: empty,
    GIT_TERMINAL_PROMPT: '0',
  }
  async function run(args: string[], cwd: string, auth = false) {
    const result = await port.run(
      ['git', '-c', 'core.hooksPath=' + join(root, 'no-hooks'), ...args],
      cwd,
      signal,
      repo.checks,
      auth
        ? {
            ...env,
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'http.extraHeader',
            GIT_CONFIG_VALUE_0:
              'Authorization: Basic ' +
              Buffer.from('x-access-token:' + (await token())).toString(
                'base64',
              ),
          }
        : env,
    )
    if (result.code !== 0 || result.lossy || !result.empty)
      throw new LylflowError(
        'PUSH',
        'Host Git transport did not complete; reconcile before retrying',
      )
    return result.stdout ?? result.text
  }
  await run(['init', '--bare', directory], root)
  await run(
    [
      '-C',
      directory,
      'fetch',
      '--no-tags',
      '--',
      await realpath(repo.localPath),
      commit,
    ],
    root,
  )
  const remote = 'https://github.com/' + repo.repository + '.git'
  const advertised = (
    await run(
      ['-C', directory, 'ls-remote', '--heads', remote, 'refs/heads/' + head],
      root,
      true,
    )
  ).trim()
  if (advertised) {
    if (advertised.split(/\s+/)[0] !== commit)
      throw new LylflowError(
        'REMOTE_CONFLICT',
        'Task branch changed on GitHub; preserve its existing commits',
      )
    return
  }
  await run(
    [
      '-C',
      directory,
      'push',
      '--force-with-lease=refs/heads/' + head + ':',
      remote,
      commit + ':refs/heads/' + head,
    ],
    root,
    true,
  )
}
