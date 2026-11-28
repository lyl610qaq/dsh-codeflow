/** Compilation and unit checks share one subprocess executor and independent evidence. */
import { digest } from './ids.ts'
import { LylflowError } from './error.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
export interface CheckProfile {
  prepare?: string[]
  compile: string[]
  unit: string[]
  timeoutMs: number
  outputBytes: number
  graceMs: number
}
export interface CommandPort {
  run(
    argv: readonly string[],
    cwd: string,
    signal: AbortSignal,
    limits: CheckProfile,
    env?: NodeJS.ProcessEnv,
  ): Promise<{
    code: number | null
    text: string
    empty: boolean
    stdout?: string
    lossy?: boolean
  }>
}
export interface Check {
  status: 'passed' | 'failed' | 'not_run'
  code?: number | null
  diagnostic?: string
  durationMs?: number
}
export interface CheckResults {
  compile: Check
  unit: Check
}
export function profileDigest(profile: CheckProfile): string {
  return digest(JSON.stringify(profile))
}
export function verificationAllowsPublish(
  report: unknown,
  commit: string,
  profile: CheckProfile,
): boolean {
  if (!report || typeof report !== 'object') return false
  const value = report as Record<string, unknown>
  const passed = (check: unknown) =>
    !!check &&
    typeof check === 'object' &&
    'status' in check &&
    check.status === 'passed'
  return (
    value.commit === commit &&
    value.profileDigest === profileDigest(profile) &&
    passed(value.compile) &&
    passed(value.unit)
  )
}
export async function runRepositoryChecks(
  port: CommandPort,
  cwd: string,
  profile: CheckProfile,
  signal: AbortSignal,
): Promise<CheckResults> {
  async function check(argv: string[]): Promise<Check> {
    if (!argv.length)
      return { status: 'failed', diagnostic: 'Empty check command' }
    const started = Date.now()
    try {
      const result = await port.run(argv, cwd, signal, profile)
      return {
        status:
          result.code === 0 && result.empty && !signal.aborted
            ? 'passed'
            : 'failed',
        code: result.code,
        diagnostic: result.text,
        durationMs: Date.now() - started,
      }
    } catch (error) {
      if (
        error instanceof LylflowError &&
        error.code === 'LYLFLOW_PROCESS_RETAINED'
      )
        throw error
      return {
        status: 'failed',
        diagnostic: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - started,
      }
    }
  }
  const preparation = profile.prepare ? await check(profile.prepare) : undefined
  const compile =
    preparation && preparation.status !== 'passed'
      ? preparation
      : await check(profile.compile)
  const unit =
    compile.status === 'passed'
      ? await check(profile.unit)
      : { status: 'not_run' as const }
  return { compile, unit }
}

/** Validate a committed candidate without inheriting untracked implementation files. */
export async function verifyCandidate(
  port: CommandPort,
  repository: string,
  commit: string,
  profile: CheckProfile,
  signal: AbortSignal,
) {
  const directory = await mkdtemp(join(tmpdir(), 'lylflow-verify-'))
  const checkout = join(directory, 'checkout')
  let retained = false
  await import('node:fs/promises').then((fs) => fs.mkdir(checkout))
  const configFile = join(directory, 'empty-config')
  await import('node:fs/promises').then((fs) => fs.writeFile(configFile, ''))
  async function git(argv: string[], cwd = repository, cleanup = false) {
    const result = await port.run(
      [
        'git',
        '--no-pager',
        '-c',
        'core.hooksPath=' + join(directory, 'no-hooks'),
        ...argv,
      ],
      cwd,
      cleanup ? new AbortController().signal : signal,
      profile,
      {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_SYSTEM: configFile,
        GIT_CONFIG_GLOBAL: configFile,
        GIT_CONFIG_COUNT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        GIT_TEMPLATE_DIR: join(directory, 'no-templates'),
      },
    )
    if (!result.empty) {
      retained = true
      throw new LylflowError(
        'PROCESS_RETAINED',
        'Verification Git process state is unknown at ' + checkout,
      )
    }
    if (result.code !== 0 || result.lossy)
      throw new LylflowError('GIT', result.text)
    return (result.stdout ?? result.text).trim()
  }
  try {
    await git(['init'], checkout)
    await git(['fetch', '--no-tags', '--', repository, commit], checkout)
    await git(['checkout', '--detach', commit], checkout)
    const checks = await runRepositoryChecks(port, checkout, profile, signal)
    if ((await git(['rev-parse', 'HEAD'], checkout)) !== commit)
      return {
        kind: 'blocked' as const,
        error: 'Checks changed candidate HEAD',
      }
    if (await git(['status', '--porcelain', '--untracked-files=no'], checkout))
      return {
        kind: 'blocked' as const,
        error: 'Checks modified tracked files',
      }
    if (checks.compile.status !== 'passed' || checks.unit.status !== 'passed')
      return { kind: 'blocked' as const, error: JSON.stringify(checks) }
    return {
      kind: 'advance' as const,
      evidence: {
        verification: {
          ...checks,
          commit,
          profileDigest: profileDigest(profile),
        },
      },
    }
  } catch (error) {
    if (
      error instanceof LylflowError &&
      error.code === 'LYLFLOW_PROCESS_RETAINED'
    )
      retained = true
    throw error
  } finally {
    if (!retained) {
      await rm(directory, { recursive: true, force: true })
    }
  }
}
