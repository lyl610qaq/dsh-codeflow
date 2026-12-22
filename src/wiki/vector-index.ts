/** Paged repository vectors reject stale asynchronous embeddings. */
import { z } from 'zod'
import type { SqliteStore } from '../sqlite-store.ts'
import type { WikiPage } from './provider.ts'
import { LylflowError } from '../error.ts'
import { setImmediate } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { buildRetrievalSnapshot } from '../evaluation/retrieval.ts'
import type { RetrievalSnapshot } from '../evaluation/retrieval.ts'
import { canIndexRevision } from '../evaluation/eligibility.ts'
import type { EvaluationAdmission } from '../evaluation/admission.ts'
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
type Vector = z.infer<typeof Vector>
const Catalog = z.object({
  pending: z.boolean().optional(),
  generation: z.number().default(0),
  digest: z.string(),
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
  private eligible(repo: string, item: Vector, model: string) {
    if (!item.id.startsWith('projects/repo-' + repo + '/')) return false
    if (item.model !== model || item.vector.length !== this.limits.dimensions)
      return false
    const length = norm(item.vector)
    if (!length || !Number.isFinite(length)) return false
    if (
      !canIndexRevision(this.store, repo, item.id, item.digest, item.generation)
    )
      return false
    const catalog = this.store.get('pages:' + repo, item.id, Catalog)
    return (
      !catalog ||
      (!catalog.pending &&
        catalog.generation === item.generation &&
        catalog.digest === item.digest)
    )
  }
  private async scanCorpus(
    repo: string,
    model: string,
    token: string,
    signal: AbortSignal,
    visit: (item: Vector) => boolean | Promise<boolean>,
    admittedChanges?: EvaluationAdmission,
  ): Promise<string | null> {
    const digest = createHash('sha256').update(JSON.stringify({ repo, model }))
    const prefix = admittedChanges ? 'projects/repo-' + repo + '/changes/' : ''
    if (admittedChanges) digest.update(prefix)
    let cursor = prefix
    scan: for (;;) {
      signal.throwIfAborted()
      if (this.store.changeToken() !== token || this.provider.model !== model)
        return null
      const rows = this.store.page(
        'vectors:' + repo,
        cursor,
        this.limits.maxRows,
        this.limits.maxBytes,
      )
      if (!rows.length) break
      for (const row of rows) {
        if (!row.id.startsWith(prefix)) break scan
        cursor = row.id
        const item = Vector.parse(row.value)
        if (item.id !== row.id || !this.eligible(repo, item, model)) continue
        if (admittedChanges) {
          const report = admittedChanges.currentReport(
            repo,
            item.id,
            item.digest,
            item.generation,
          )
          if (!report || report.decision.kind === 'rejected') continue
        }
        digest.update(
          JSON.stringify([item.id, item.digest, item.generation, item.model]),
        )
        if (!(await visit(item))) return null
      }
      await setImmediate(undefined, { signal })
    }
    return this.store.changeToken() === token && this.provider.model === model
      ? digest.digest('hex')
      : null
  }
  /** Validate the current corpus using actual files, without running another query.
   * @param repo Owning project.
   * @param signal Cancels paged scans and file observation.
   * @returns Query-independent identity, or unavailable when files, metadata or model changed.
   */
  async currentCorpus(
    repo: string,
    signal: AbortSignal,
  ): Promise<{
    corpusSnapshotDigest: string | null
    model: string
    coverage: { status: 'complete' | 'unavailable'; reason: string }
  }> {
    const model = this.provider.model
    const token = this.store.changeToken()
    const corpusSnapshotDigest = await this.scanCorpus(
      repo,
      model,
      token,
      signal,
      async (item) => {
        const page = await this.wiki.read(item.id)
        signal.throwIfAborted()
        return page?.id === item.id && page.digest === item.digest
      },
    )
    return {
      corpusSnapshotDigest,
      model,
      coverage: {
        status: corpusSnapshotDigest === null ? 'unavailable' : 'complete',
        reason:
          corpusSnapshotDigest === null
            ? 'Corpus files, metadata or embedding model changed during validation'
            : 'Current eligible vector identities matched their observed files',
      },
    }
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
    if (!canIndexRevision(this.store, repo, id, page.digest, generation))
      return false
    if (metadata?.pending) return false
    if (metadata && metadata.digest !== page.digest) return false
    const vector = await this.provider.embed(page.body, signal)
    signal.throwIfAborted()
    this.valid(vector)
    const current = await this.wiki.read(id)
    if (current?.digest !== page.digest || this.provider.model !== model)
      return false
    return this.store.transaction(() => {
      if (!canIndexRevision(this.store, repo, id, page.digest, generation))
        return false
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
  /**
   * Search current vectors and return only byte-bounded injectable excerpts.
   * @param repo Owning project.
   * @param query Actual query text sent to the embedding provider.
   * @param signal Cancels embedding and paged scanning.
   * @returns Pages from the same retrieval capture used by searchWithSnapshot.
   */
  async search(repo: string, query: string, signal: AbortSignal) {
    return (await this.searchWithSnapshot(repo, query, signal)).pages
  }
  /**
   * Capture the ranked identities and exact excerpts during the original search.
   * @param repo Owning project.
   * @param query Actual query text sent to the embedding provider.
   * @param signal Cancels embedding and paged scanning.
   * @param context Optional baseline and purpose. Supplying admittedChanges restricts ranking and corpus identity to reviewed change revisions.
   * @returns Injectable pages and their immutable evaluation evidence; no second query is made.
   */
  async searchWithSnapshot(
    repo: string,
    query: string,
    signal: AbortSignal,
    context: {
      baselineSha?: string | null
      purpose?: RetrievalSnapshot['purpose']
      admittedChanges?: EvaluationAdmission
    } = {},
  ): Promise<{ pages: WikiPage[]; snapshot: RetrievalSnapshot }> {
    const model = this.provider.model
    const token = this.store.changeToken()
    const unavailable = () => ({
      pages: [],
      snapshot: buildRetrievalSnapshot({
        repoId: repo,
        query,
        model,
        topK: this.limits.topK,
        baselineSha: context.baselineSha ?? null,
        purpose: context.purpose ?? 'requirement',
        corpusSnapshotDigest: null,
        ranked: [],
        injected: [],
        coverage: {
          status: 'unavailable',
          reason:
            'Corpus changed during retrieval; no consistent corpus identity is available',
        },
      }),
    })
    const vector = await this.provider.embed(query, signal)
    signal.throwIfAborted()
    if (this.provider.model !== model)
      throw new LylflowError(
        'VECTOR_MODEL_CHANGED',
        'Embedding model changed during retrieval; retry with the current model',
      )
    this.valid(vector)
    if (this.store.changeToken() !== token) return unavailable()
    const queryNorm = norm(vector)
    const hits: {
      id: string
      digest: string
      generation: number
      score: number
    }[] = []
    const corpusSnapshotDigest = await this.scanCorpus(
      repo,
      model,
      token,
      signal,
      (item) => {
        const itemNorm = norm(item.vector)
        const score = item.vector.reduce(
          (sum, value, i) =>
            sum + (value / itemNorm) * (vector[i]! / queryNorm),
          0,
        )
        hits.push({
          id: item.id,
          digest: item.digest,
          generation: item.generation,
          score,
        })
        hits.sort((a, b) => b.score - a.score)
        if (hits.length > this.limits.topK) hits.pop()
        return true
      },
      context.admittedChanges,
    )
    if (corpusSnapshotDigest === null) return unavailable()
    const results: WikiPage[] = []
    const injected: RetrievalSnapshot['injected'] = []
    let bytes = 2
    for (const hit of hits) {
      signal.throwIfAborted()
      const page = await this.wiki.read(hit.id)
      if (this.store.changeToken() !== token) return unavailable()
      const catalog = this.store.get(
        'pages:' + repo,
        hit.id,
        z.object({
          pending: z.boolean().optional(),
          generation: z.number().default(0),
          digest: z.string(),
        }),
      )
      if (
        page?.id === hit.id &&
        page.digest === hit.digest &&
        canIndexRevision(
          this.store,
          repo,
          hit.id,
          hit.digest,
          hit.generation,
        ) &&
        (!catalog ||
          (!catalog.pending &&
            catalog.digest === hit.digest &&
            catalog.generation === hit.generation))
      ) {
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
        const separator = results.length ? 1 : 0
        const room =
          (this.limits.contextBytes ?? this.limits.maxBytes) - bytes - separator
        if (Buffer.byteLength(JSON.stringify(excerpt)) > room) continue
        let lower = 0
        let upper = page.body.length
        let fitted = false
        while (lower <= upper) {
          const middle = Math.floor((lower + upper) / 2)
          const body = page.body
            .slice(0, middle)
            .replace(/[\uD800-\uDBFF]$/, '')
          const candidate = {
            ...excerpt,
            body,
            truncated: body.length !== page.body.length,
          }
          if (Buffer.byteLength(JSON.stringify(candidate)) <= room) {
            excerpt.body = body
            fitted = true
            lower = middle + 1
          } else upper = middle - 1
        }
        if (!fitted) continue
        excerpt.truncated = excerpt.body.length !== page.body.length
        bytes += Buffer.byteLength(JSON.stringify(excerpt)) + separator
        results.push(excerpt)
        injected.push({
          pageId: excerpt.id,
          digest: excerpt.digest,
          generation: hit.generation,
          score: hit.score,
          title: excerpt.title,
          body: excerpt.body,
          sources: excerpt.sources,
          truncated: excerpt.truncated,
        })
      } else return unavailable()
    }
    signal.throwIfAborted()
    if (this.store.changeToken() !== token) return unavailable()
    if (this.provider.model !== model)
      throw new LylflowError(
        'VECTOR_MODEL_CHANGED',
        'Embedding model changed during retrieval; retry with the current model',
      )
    return {
      pages: results,
      snapshot: buildRetrievalSnapshot({
        repoId: repo,
        query,
        model,
        topK: this.limits.topK,
        baselineSha: context.baselineSha ?? null,
        purpose: context.purpose ?? 'requirement',
        corpusSnapshotDigest,
        ranked: hits.map(({ id, ...hit }) => ({ pageId: id, ...hit })),
        injected,
        coverage: {
          status: 'complete',
          reason:
            'Ranked identities and exact excerpts captured in the original vector scan',
        },
      }),
    }
  }
}
