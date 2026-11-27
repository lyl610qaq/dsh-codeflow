/** Paged repository vectors reject stale asynchronous embeddings. */
import { z } from 'zod'
import type { SqliteStore } from '../sqlite-store.ts'
import type { WikiPage } from './eli.ts'
import { LylflowError } from '../error.ts'
const Vector = z.object({
  id: z.string(),
  digest: z.string(),
  model: z.string(),
  vector: z.array(z.number().finite()),
})
export interface Embedder {
  model: string
  embed(text: string, signal: AbortSignal): Promise<number[]>
}
export interface WikiReader {
  read(id: string): Promise<WikiPage | null>
  listPage(
    repo: string,
    cursor: string,
    limit: number,
  ): { id: string; digest: string }[]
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
    },
  ) {}
  private valid(vector: number[]) {
    if (
      vector.length !== this.limits.dimensions ||
      vector.some((n) => !Number.isFinite(n)) ||
      !Math.hypot(...vector)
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
    const metadata = this.store.get(
      'pages:' + repo,
      id,
      z.record(z.string(), z.unknown()),
    )
    if (metadata?.pending) return false
    if (metadata && metadata.digest !== page.digest)
      this.store.put('pages:' + repo, id, { ...metadata, digest: page.digest })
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
        z.object({ digest: z.string(), pending: z.boolean().optional() }),
      )
      if (catalog && (catalog.pending || catalog.digest !== page.digest))
        return false
      this.store.put('vectors:' + repo, id, {
        id,
        digest: page.digest,
        model,
        vector,
      })
      return true
    })
  }
  async search(repo: string, query: string, signal: AbortSignal) {
    let sourceCursor = ''
    for (;;) {
      signal.throwIfAborted()
      const catalog = this.wiki.listPage(
        repo,
        sourceCursor,
        this.limits.maxRows,
      )
      if (!catalog.length) break
      for (const page of catalog) {
        sourceCursor = page.id
        const saved = this.store.get('vectors:' + repo, page.id, Vector)
        const current = await this.wiki.read(page.id)
        if (!current) {
          this.store.delete('vectors:' + repo, page.id)
          this.store.delete('pages:' + repo, page.id)
          continue
        }
        if (
          !saved ||
          saved.model !== this.provider.model ||
          saved.digest !== current.digest
        )
          await this.index(repo, page.id, signal)
      }
    }
    const vector = await this.provider.embed(query, signal)
    this.valid(vector)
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
          z.object({ pending: z.boolean().optional() }),
        )
        if (catalog?.pending) continue
        if (
          item.model !== this.provider.model ||
          item.vector.length !== vector.length
        )
          continue
        const dot = item.vector.reduce(
          (sum, value, i) => sum + value * vector[i]!,
          0,
        )
        hits.push({
          id: item.id,
          digest: item.digest,
          score: dot / (Math.hypot(...item.vector) * Math.hypot(...vector)),
        })
        hits.sort((a, b) => b.score - a.score)
        if (hits.length > this.limits.topK) hits.pop()
      }
    }
    const results: WikiPage[] = []
    for (const hit of hits) {
      const page = await this.wiki.read(hit.id)
      if (page?.digest === hit.digest) results.push(page)
    }
    return results
  }
}
