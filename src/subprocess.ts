/** DSH process-tree execution with bounded output and explicit cleanup observation. */
import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-subprocess'
import '@deepseek-ai/dsh-sandbox'
import type { CommandPort, CheckProfile } from './verify.ts'
import { LylflowError } from './error.ts'
export function commandPort(ctx: Context): CommandPort {
  return {
    async run(
      argv: readonly string[],
      cwd: string,
      signal: AbortSignal,
      limits: CheckProfile,
      env?: NodeJS.ProcessEnv,
    ) {
      const deadline = AbortSignal.any([
        signal,
        AbortSignal.timeout(limits.timeoutMs),
      ])
      const confined = env
        ? argv
        : (
            await ctx.sandbox.confine(
              argv,
              { mode: 'workspace-write', workspaceRoot: cwd },
              deadline,
            )
          ).argv
      const handle = await ctx.subprocess.spawn({
        argv: confined,
        cwd,
        signal: deadline,
        graceMs: limits.graceMs,
        env: env ?? { GIT_CONFIG_COUNT: '0' },
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: limits.outputBytes },
          stderr: { maxBytes: limits.outputBytes },
        },
      })
      try {
        const outcome = await handle.done
        const empty = await handle.waitForExit(deadline)
        if (!empty || deadline.aborted)
          throw new LylflowError(
            'CHECK_TIMEOUT',
            'Process tree did not finish within its deadline',
          )
        const stdout = handle.collected.stdout?.readFrom(0)
        const stderr = handle.collected.stderr?.readFrom(0)
        return {
          code: outcome.exitCode,
          text: [stdout?.text, stderr?.text].filter(Boolean).join('\n'),
          stdout: stdout?.text ?? '',
          lossy: !!(stdout?.lossy || stderr?.lossy),
          empty,
        }
      } finally {
        handle.terminate()
        let empty
        try {
          empty = await handle.waitForExit(AbortSignal.timeout(limits.graceMs))
        } catch (error) {
          throw new LylflowError(
            'PROCESS_RETAINED',
            'Cannot observe process tree; quarantine this checkout',
            { cause: error },
          )
        }
        if (!empty)
          throw new LylflowError(
            'PROCESS_RETAINED',
            'Process tree remains live; keep this checkout quarantined',
          )
      }
    },
  }
}
