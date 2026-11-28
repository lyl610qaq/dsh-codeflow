/** Paged repository vectors reject stale asynchronous embeddings. */
import { z } from 'zod'
import type { SqliteStore } from '../sqlite-store.ts'
import type { WikiPage } from './provider.ts'
import { LylflowError } from '../error.ts'
import { setImmediate } from 'node:timers/promises'
function norm(vector: number[]) {
  let value = 0
  for (const item of vector) value = Math.hypot(value, item)
  return value
}
const Vector = z.object({
  id: z.string(),
  digest: z.string(),
  model: z.string(),
  generation: z.number().default(0),
  vector: z.array(z.number().finite()),
})
export interface Embedder {
  model: string
  embed(text: string, signal: AbortSignal): Promise<number[]>
}
export interface WikiReader {
  read(id: string): Promise<WikiPage | null>
}
export class WikiIndex {
  constructor(
    readonly store: SqliteStore,
    readonly wiki: WikiReader,
    readonly provider: Embedder,
    readonly limits: {
      maxRows: number
      maxBytes: number
      dimensions: number
      topK: number
      contextBytes?: number
    },
  ) {}
  private valid(vector: number[]) {
    if (
      vector.length !== this.limits.dimensions ||
      vector.some((n) => !Number.isFinite(n)) ||
      !norm(vector) ||
      !Number.isFinite(norm(vector))
    )
      throw new LylflowError('VECTOR', 'Invalid embedding dimensions or values')
  }
  async index(repo: string, id: string, signal: AbortSignal) {
    if (!id.startsWith('projects/repo-' + repo + '/'))
      throw new LylflowError('PROJECT', 'Foreign Wiki page')
    const page = await this.wiki.read(id)
    if (!page) {
      this.store.delete('vectors:' + repo, id)
      return false
    }
    const model = this.provider.model
    const generation =
      this.store.get(
        'pages:' + repo,
        id,
        z.object({ generation: z.number().default(0) }),
      )?.generation ?? 0
    const metadata = this.store.get(
      'pages:' + repo,
      id,
      z.record(z.string(), z.unknown()),
    )
    if (metadata?.pending) return false
    if (metadata && metadata.digest !== page.digest) return false
    const vector = await this.provider.embed(page.body, signal)
    signal.throwIfAborted()
    this.valid(vector)
    const current = await this.wiki.read(id)
    if (current?.digest !== page.digest || this.provider.model !== model)
      return false
    return this.store.transaction(() => {
      const catalog = this.store.get(
        'pages:' + repo,
        id,
        z.object({
          digest: z.string(),
          pending: z.boolean().optional(),
          generation: z.number().default(0),
        }),
      )
      if (
        catalog &&
        (catalog.pending ||
          catalog.digest !== page.digest ||
          catalog.generation !== generation)
      )
        return false
      this.store.put('vectors:' + repo, id, {
        id,
        digest: page.digest,
        model,
        generation,
        vector,
      })
      return true
    })
  }
  async search(repo: string, query: string, signal: AbortSignal) {
    const vector = await this.provider.embed(query, signal)
    this.valid(vector)
    const queryNorm = norm(vector)
    const hits: { id: string; digest: string; score: number }[] = []
    let cursor = ''
    for (;;) {
      signal.throwIfAborted()
      const page = this.store.page(
        'vectors:' + repo,
        cursor,
        this.limits.maxRows,
        this.limits.maxBytes,
      )
      if (!page.length) break
      for (const row of page) {
        cursor = row.id
        const item = Vector.parse(row.value)
        const catalog = this.store.get(
          'pages:' + repo,
          item.id,
          z.object({
            pending: z.boolean().optional(),
            generation: z.number().default(0),
            digest: z.string(),
          }),
        )
        if (catalog?.pending) continue
        if (
          catalog &&
          (catalog.generation !== item.generation ||
            catalog.digest !== item.digest)
        )
          continue
        if (
          item.model !== this.provider.model ||
          item.vector.length !== vector.length
        )
          continue
        const itemNorm = norm(item.vector)
        if (!itemNorm || !Number.isFinite(itemNorm)) continue
        const score = item.vector.reduce(
          (sum, value, i) =>
            sum + (value / itemNorm) * (vector[i]! / queryNorm),
          0,
        )
        hits.push({
          id: item.id,
          digest: item.digest,
          score,
        })
        hits.sort((a, b) => b.score - a.score)
        if (hits.length > this.limits.topK) hits.pop()
      }
      await setImmediate(undefined, { signal })
    }
    const results: WikiPage[] = []
    let bytes = 0
    for (const hit of hits) {
      const page = await this.wiki.read(hit.id)
      if (page?.digest === hit.digest) {
        const sources = z.array(z.string()).safeParse(page.frontmatter?.sources)
        const excerpt = {
          id: page.id,
          title: page.title,
          body: '',
          digest: page.digest,
          sources: sources.success
            ? sources.data
            : [...page.body.matchAll(/^Source (.+)$/gm)].map(
                (match) => match[1]!,
              ),
          truncated: true,
        }
        const room =
          (this.limits.contextBytes ?? this.limits.maxBytes) -
          bytes -
          Buffer.byteLength(JSON.stringify(excerpt))
        if (room <= 0) continue
        // One UTF-16 code unit needs at most six bytes after JSON escaping.
        excerpt.body = page.body
          .slice(0, Math.floor(room / 6))
          .replace(/[\uD800-\uDBFF]$/, '')
        excerpt.truncated = excerpt.body.length !== page.body.length
        bytes += Buffer.byteLength(JSON.stringify(excerpt))
        results.push(excerpt)
      }
    }
    return results
  }
}
