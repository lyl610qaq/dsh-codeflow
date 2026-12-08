/** Task-scoped, logged disclosure reads enforce UTF-8 budgets including metadata. */
import { z } from 'zod'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../config.ts'
import { LylflowError } from '../error.ts'
import type { DisclosurePage } from './disclosure.ts'
import type { WikiSnapshot } from './snapshots.ts'
export function createWikiReader(
  snapshots: {
    page(snapshotId: string, pageId: string): Promise<DisclosurePage>
  },
  snapshot: WikiSnapshot,
  limits: Config['wikiDisclosure'],
  baseline: string,
  previous = { reads: 0, bytes: 0 },
  checkpoint?: (usage: { reads: number; bytes: number }) => void,
  capture?: (
    request: { pageId: string; startLine?: number; lineCount?: number },
    result: {
      pageId: string
      title: string
      text: string
      snapshotId: string
      sourceCommit: string
      startLine: number
      endLine: number
      truncated: boolean
      sources: DisclosurePage['sources']
    },
  ) => void,
) {
  let reads = previous.reads
  let bytes = previous.bytes
  const Args = z.object({
    pageId: z.string(),
    startLine: z.number().int().positive().default(1),
    lineCount: z.number().int().positive().default(200),
  })
  return {
    snapshot,
    async read(
      input: { pageId: string; startLine?: number; lineCount?: number },
      initial = false,
    ) {
      const parsed = Args.safeParse(input)
      if (!parsed.success)
        throw new LylflowError(
          'WIKI_READ_RANGE',
          'Use positive integer startLine and lineCount',
        )
      const args = parsed.data
      if (!args.pageId.startsWith('projects/repo-' + snapshot.repoId + '/'))
        throw new LylflowError(
          'WIKI_PROJECT_MISMATCH',
          'Use a page ID from this project overview',
        )
      if (!initial && reads >= limits.maxReads)
        throw new LylflowError(
          'WIKI_READ_BUDGET',
          'Read limit reached; continue using already recorded evidence',
        )
      if (!initial) reads++
      checkpoint?.({ reads, bytes })
      const page = await snapshots.page(snapshot.snapshotId, args.pageId)
      const lines = page.body.replace(/\n$/, '').split('\n')
      if (args.startLine > lines.length)
        throw new LylflowError(
          'WIKI_READ_RANGE',
          'startLine exceeds page length',
        )
      const cap =
        page.level === 0
          ? limits.overviewBytes
          : page.level === 1
            ? limits.moduleBytes
            : limits.detailBytes
      const result = {
        pageId: page.pageId,
        title: page.title,
        level: page.level,
        snapshotId: snapshot.snapshotId,
        sourceCommit: snapshot.sourceCommit,
        startLine: args.startLine,
        endLine: args.startLine - 1,
        text: '',
        sources: page.sources,
        children: page.children,
        nextLine: args.startLine as number | null,
        truncated: true,
        ...(baseline !== snapshot.sourceCommit
          ? {
              warning: {
                code: 'LYLFLOW_WIKI_SNAPSHOT_STALE',
                message:
                  'Wiki differs from task baseline ' +
                  baseline +
                  '; verify against pinned code before acting.',
              },
            }
          : {}),
      }
      const text: string[] = []
      for (
        let i = args.startLine - 1;
        i < Math.min(lines.length, args.startLine - 1 + args.lineCount);
        i++
      ) {
        const candidate = [...text, lines[i]!].join('\n')
        if (
          Buffer.byteLength(JSON.stringify({ ...result, text: candidate })) >
          Math.min(cap, limits.totalBytes - bytes)
        )
          break
        text.push(lines[i]!)
      }
      if (!text.length)
        throw new LylflowError(
          'WIKI_READ_BUDGET',
          'Page metadata or line exceeds remaining byte budget; request a smaller page',
        )
      result.text = text.join('\n')
      result.endLine = args.startLine + text.length - 1
      result.nextLine =
        result.endLine < lines.length ? result.endLine + 1 : null
      result.truncated = result.nextLine !== null
      const used = Buffer.byteLength(JSON.stringify(result))
      if (used > cap || used + bytes > limits.totalBytes)
        throw new LylflowError(
          'WIKI_READ_BUDGET',
          'Read exceeds remaining byte budget',
        )
      bytes += used
      checkpoint?.({ reads, bytes })
      capture?.(input, result)
      return result
    },
    usage() {
      return { reads, bytes }
    },
  }
}
export type WikiReaderBinding = ReturnType<typeof createWikiReader>
export function registerWikiReadTool(
  ctx: Context,
  binding: WikiReaderBinding,
): () => void {
  return ctx.tools.register(
    defineTool({
      name: 'lylflow_wiki_read',
      description:
        'Read one page fragment from the task pinned project Wiki snapshot. Start with overview child page IDs; follow module links to evidence. Stale evidence must be checked against the task code baseline.',
      parameters: {
        pageId: {
          type: 'string',
          description:
            'Project page ID from the overview or module child index.',
        },
        startLine: {
          type: 'integer',
          description: 'First line, starting at 1.',
        },
        lineCount: {
          type: 'integer',
          description:
            'Maximum complete lines; byte and task budgets also apply.',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        exec.signal.throwIfAborted()
        const result = await binding.read({
          pageId: args.pageId ?? '',
          startLine: args.startLine,
          lineCount: args.lineCount,
        })
        exec.signal.throwIfAborted()
        return JSON.stringify(result)
      },
    }),
  )
}
