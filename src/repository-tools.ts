/** Scoped repository tools share bounded readers with initial agent context. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readRepository } from './repository-context.ts'
import { runRepositoryChecks } from './verify.ts'
import type { CommandPort, CheckProfile } from './verify.ts'
export function registerRepositoryTools(
  ctx: Context,
  checkout: string,
  phase: 'planning' | 'implementing',
  port: CommandPort,
  checks: CheckProfile,
  limits: { maxFiles: number; maxBytes: number },
): () => void {
  const disposers: (() => void)[] = []
  for (const [name, kind] of [
    ['read_code_structure', 'structure'],
    ['read_coding_conventions', 'conventions'],
  ] as const) {
    disposers.push(
      ctx.tools.register(
        defineTool({
          name,
          description:
            kind === 'structure'
              ? 'Read bounded package structure, entries and nearby source paths in the assigned checkout.'
              : 'Read applicable repository instructions and cited nearby implementation and test examples. Follow the explicit rules and existing coding conventions.',
          parameters: {
            path: {
              type: 'string',
              description:
                'Project-relative path. Omission selects the checkout root.',
            },
          },
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          async execute(args, exec) {
            exec.signal.throwIfAborted()
            return JSON.stringify(
              await readRepository(checkout, args.path ?? '.', kind, limits),
            )
          },
        }),
      ),
    )
  }
  if (phase === 'implementing')
    disposers.push(
      ctx.tools.register(
        defineTool({
          name: 'run_compile_and_unit_tests',
          description:
            'Run the configured compilation and unit-test commands in this checkout. Both must pass. Host independently verifies the final commit before publication.',
          parameters: {},
          output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
          },
          async execute(_args, exec) {
            return JSON.stringify(
              await runRepositoryChecks(port, checkout, checks, exec.signal),
            )
          },
        }),
      ),
    )
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}
