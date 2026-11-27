/** Bounded embedding HTTP transport, using an explicit configured credential. */
import { z } from 'zod'
import type { Embedder } from './vector-index.ts'
import { LylflowError } from '../error.ts'
export async function boundedJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  if (!response.ok)
    throw new LylflowError(
      'HTTP',
      'Remote request failed with status ' + response.status,
    )
  const reader = response.body?.getReader()
  if (!reader) throw new LylflowError('HTTP', 'Empty remote response')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > maxBytes)
        throw new LylflowError('LIMIT', 'Remote response exceeds byte limit')
      chunks.push(next.value)
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}
export function createEmbeddingProvider(
  config: { url: string; model: string; maxBytes: number; timeoutMs: number },
  token: () => Promise<string>,
): Embedder {
  return {
    model: config.model,
    async embed(text, signal) {
      const response = await fetch(config.url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + (await token()),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: config.model, input: text }),
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(config.timeoutMs),
        ]),
      })
      const parsed = z
        .object({
          data: z
            .array(z.object({ embedding: z.array(z.number().finite()) }))
            .length(1),
        })
        .parse(await boundedJson(response, config.maxBytes))
      return parsed.data[0]!.embedding
    },
  }
}
