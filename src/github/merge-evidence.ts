/** Merge evidence combines the complete PR inventory with pinned repository contents. */
import { z } from 'zod'
import type { GitHubApi } from './api.ts'
import { LylflowError } from '../error.ts'
export async function readMergeEvidence(
  api: Pick<GitHubApi, 'request'>,
  repository: string,
  pr: number,
  commit: string,
  changedFiles: number,
  maxBytes: number,
  signal: AbortSignal,
) {
  const files = z
    .array(
      z.object({
        filename: z.string(),
        patch: z.string().optional(),
        status: z.string(),
      }),
    )
    .parse(
      await api.request(
        '/repos/' + repository + '/pulls/' + pr + '/files?per_page=100',
        signal,
      ),
    )
  if (files.length !== changedFiles || files.some((file) => !file.patch))
    throw new LylflowError(
      'MERGE_EVIDENCE',
      'Merge file inventory is incomplete',
    )
  const results: {
    filename: string
    status: string
    patch: string
    content: string | null
  }[] = []
  let bytes = 0
  for (const file of files) {
    let content: string | null = null
    if (file.status !== 'removed') {
      const result = z
        .object({
          type: z.literal('file'),
          path: z.string(),
          encoding: z.literal('base64'),
          size: z.number().int().nonnegative(),
          content: z.string(),
        })
        .parse(
          await api.request(
            '/repos/' +
              repository +
              '/contents/' +
              file.filename.split('/').map(encodeURIComponent).join('/') +
              '?ref=' +
              commit,
            signal,
          ),
        )
      const decoded = Buffer.from(result.content, 'base64')
      if (result.path !== file.filename || decoded.length !== result.size)
        throw new LylflowError(
          'MERGE_EVIDENCE',
          'Merged file identity or size differs',
        )
      content = new TextDecoder('utf-8', { fatal: true }).decode(decoded)
    }
    const row = {
      filename: file.filename,
      status: file.status,
      patch: file.patch!,
      content,
    }
    bytes += Buffer.byteLength(JSON.stringify(row))
    if (bytes > maxBytes)
      throw new LylflowError(
        'LIMIT',
        'Merged evidence exceeds configured byte budget',
      )
    results.push(row)
  }
  return results
}
