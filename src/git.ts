/** Host-owned Git calls use argv and the DSH managed subprocess tree. */
import type { CommandPort, CheckProfile } from './verify.ts'
import { LylflowError } from './error.ts'
export class Git {
  constructor(
    readonly port: CommandPort,
    readonly cwd: string,
    readonly limits: CheckProfile,
  ) {}
  async raw(args: string[], signal: AbortSignal): Promise<string> {
    const result = await this.port.run(
      ['git', '--no-pager', ...args],
      this.cwd,
      signal,
      this.limits,
    )
    if (result.code !== 0 || !result.empty)
      throw new LylflowError('GIT', 'Git command failed: ' + result.text)
    if (result.lossy)
      throw new LylflowError(
        'LIMIT',
        'Git output was truncated; increase the configured byte limit',
      )
    return result.stdout ?? result.text
  }
  async run(args: string[], signal: AbortSignal): Promise<string> {
    return (await this.raw(args, signal)).trim()
  }
  async clean(signal: AbortSignal): Promise<boolean> {
    return (
      (await this.run(
        ['status', '--porcelain', '--untracked-files=no'],
        signal,
      )) === ''
    )
  }
}
