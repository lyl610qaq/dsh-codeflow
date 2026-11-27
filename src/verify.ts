/** Compilation and unit checks share one subprocess executor and independent evidence. */
import { digest } from './ids.ts'
import { LylflowError } from './error.ts'
export interface CheckProfile {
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
  const compile = await check(profile.compile)
  const unit =
    compile.status === 'passed'
      ? await check(profile.unit)
      : { status: 'not_run' as const }
  return { compile, unit }
}
