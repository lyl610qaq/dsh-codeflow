/** Immutable generation reads and atomic activation after revision-aware projection. */
import { z } from 'zod'
import type { Config } from '../config.ts'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import { DisclosurePage } from './disclosure.ts'
import type { Wiki } from './provider.ts'
import { PageId } from './types.ts'
import type { SnapshotAdmissions } from '../evaluation/snapshot.ts'
export const SnapshotId = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .brand<'WikiSnapshotId'>()
export const WikiSnapshot = z.object({
  version: z.literal(1),
  snapshotId: SnapshotId,
  repoId: z.string().regex(/^\d+$/),
  sourceCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
  createdAt: z.string(),
  bytes: z.number().int().nonnegative(),
  pages: z.array(
    z.object({
      pageId: PageId,
      digest: z.string().regex(/^[a-f0-9]{64}$/),
      level: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    }),
  ),
})
export type WikiSnapshot = z.infer<typeof WikiSnapshot>
const Active = z.object({ version: z.literal(1), snapshotId: SnapshotId })
export class WikiSnapshots {
  constructor(
    readonly wiki: Wiki,
    readonly limits: Config['wikiDisclosure'],
  ) {}
  active(repoId: string): WikiSnapshot | undefined {
    const active = this.wiki.store.get('wiki-active-snapshot', repoId, Active)
    return (
      active &&
      this.wiki.store.get('wiki-snapshots', active.snapshotId, WikiSnapshot)
    )
  }
  get(id: string): WikiSnapshot | undefined {
    return this.wiki.store.get('wiki-snapshots', id, WikiSnapshot)
  }
  retain(snapshotId: string, taskId: string) {
    this.wiki.store.put('wiki-snapshot-refs', taskId, {
      version: 1,
      snapshotId,
    })
  }
  release(taskId: string) {
    this.wiki.store.delete('wiki-snapshot-refs', taskId)
  }
  async page(snapshotId: string, pageId: string): Promise<DisclosurePage> {
    const snapshot = this.get(snapshotId)
    if (!snapshot)
      throw new LylflowError(
        'WIKI_SNAPSHOT_STALE',
        'Pinned snapshot is unavailable; retry with a new task',
      )
    const entry = snapshot.pages.find((page) => page.pageId === pageId)
    if (!entry)
      throw new LylflowError(
        'WIKI_PAGE_NOT_FOUND',
        'Page is not present in this snapshot; use its overview child index',
      )
    const content = await this.wiki.snapshotFile(
      snapshot.repoId,
      snapshot.snapshotId,
      entry.digest + '.json',
    )
    if (digest(content) !== entry.digest)
      throw new LylflowError(
        'WIKI_SNAPSHOT_STALE',
        'Snapshot digest verification failed',
      )
    return DisclosurePage.parse(JSON.parse(content))
  }
  async publish(
    repoId: string,
    sourceCommit: string,
    input: DisclosurePage[],
    signal: AbortSignal,
    admissions?: SnapshotAdmissions,
    recovery?: {
      previousSnapshotId: string | null
      taskId: string
      generation?: number
    },
  ): Promise<WikiSnapshot> {
    if (
      this.wiki.admission &&
      (!admissions || input.some((page) => !admissions.has(page.pageId)))
    )
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Every progressive page requires evaluation before publication',
      )
    return this.wiki.snapshotOperation(repoId, signal, async () => {
      if (recovery?.generation !== undefined) {
        const target = this.wiki.store.get(
          'github-snapshot-targets',
          repoId,
          z.object({
            id: z.string(),
            generation: z.number(),
            commit: z.string(),
          }),
        )
        if (
          !target ||
          target.id !== recovery.taskId ||
          target.generation !== recovery.generation ||
          target.commit !== sourceCommit
        )
          throw new LylflowError(
            'SNAPSHOT_SUPERSEDED',
            'A newer branch target superseded this snapshot',
          )
      }
      const pages = input.map((page) => DisclosurePage.parse(page))
      if (
        pages.some(
          (page) => !page.pageId.startsWith('projects/repo-' + repoId + '/'),
        )
      )
        throw new LylflowError(
          'WIKI_PROJECT_MISMATCH',
          'Snapshot contains another project',
        )
      const encoded = pages.map((page) => JSON.stringify(page))
      const bytes = encoded.reduce(
        (sum, text) => sum + Buffer.byteLength(text),
        0,
      )
      if (
        bytes > this.limits.maxBuildBytes ||
        bytes > this.limits.snapshotBytes ||
        pages.length > this.limits.maxPagesPerBuild
      )
        throw new LylflowError(
          'WIKI_BUILD_LIMIT',
          'Snapshot exceeds generation budget',
        )
      const snapshotId = SnapshotId.parse(
        digest(JSON.stringify([1, repoId, sourceCommit, encoded])),
      )
      let previous = this.active(repoId)
      if (recovery)
        previous = recovery.previousSnapshotId
          ? this.get(recovery.previousSnapshotId)
          : undefined
      if (
        previous?.snapshotId === snapshotId &&
        !this.wiki.store.get('wiki-projection', repoId, z.boolean())
      )
        return previous
      const saved = this.get(snapshotId)
      const snapshot = WikiSnapshot.parse({
        version: 1,
        snapshotId,
        repoId,
        sourceCommit,
        createdAt: saved?.createdAt ?? new Date().toISOString(),
        bytes,
        pages: pages.map((page, i) => ({
          pageId: page.pageId,
          level: page.level,
          digest: digest(encoded[i]!),
        })),
      })
      if (admissions && this.wiki.admission) {
        const members = []
        for (const page of pages) {
          const authorization = admissions.get(page.pageId)
          if (
            !authorization ||
            authorization.candidate.repoId !== repoId ||
            authorization.candidate.pageId !== page.pageId ||
            authorization.candidate.title !== page.title ||
            authorization.candidate.body !==
              `Snapshot ${snapshotId}; source ${sourceCommit}.\n\n${page.body}` ||
            (recovery && authorization.candidate.taskId !== recovery.taskId)
          )
            throw new LylflowError(
              'EVALUATION_ADMISSION',
              'Snapshot pages differ from their authorized candidates',
            )
          members.push({
            ...authorization,
            current: await this.wiki.read(page.pageId, true),
          })
        }
        let tokens
        try {
          tokens = this.wiki.admission.beginBatch(repoId, snapshotId, members)
        } catch (error) {
          if (
            error instanceof LylflowError &&
            error.code === 'LYLFLOW_WIKI_CONFLICT'
          ) {
            for (const member of members) {
              const current = await this.wiki.read(
                member.candidate.pageId,
                true,
              )
              const generation = current
                ? (this.wiki.store.get(
                    'wiki-generations',
                    current.id,
                    z.number(),
                  ) ?? 0)
                : null
              if (
                (current?.digest ?? null) !== member.token.expectedDigest ||
                generation !== member.token.expectedGeneration
              ) {
                const result = await this.wiki.writeEvaluated(
                  member.candidate,
                  member.token,
                  signal,
                )
                if (result.kind === 'conflict')
                  throw new LylflowError(
                    'WIKI_CONFLICT',
                    'Human revision preserved; resolve candidate ' +
                      result.candidateId,
                  )
                break
              }
            }
          }
          throw error
        }
        members.forEach((member, index) =>
          admissions.set(member.candidate.pageId, {
            candidate: member.candidate,
            token: tokens[index]!,
          }),
        )
      }
      await this.prune(repoId, bytes, snapshotId)
      // Reserve generation bytes before any files can survive an interruption.
      this.wiki.store.put('wiki-snapshots', snapshotId, snapshot)
      this.wiki.store.put('wiki-builds', repoId, {
        version: 1,
        snapshotId,
        sourceCommit,
        phase: 'stage',
        ownerTaskId: recovery?.taskId,
      })
      for (let i = 0; i < pages.length; i++) {
        signal.throwIfAborted()
        await this.wiki.snapshotFile(
          repoId,
          snapshotId,
          snapshot.pages[i]!.digest + '.json',
          encoded[i]!,
        )
      }
      this.wiki.store.put('wiki-projection', repoId, true)
      for (const page of pages) {
        signal.throwIfAborted()
        const expected = this.wiki.store.get(
          'managed-pages',
          page.pageId,
          z.string(),
        )
        const current = await this.wiki.read(page.pageId, true)
        if (
          !admissions &&
          current?.body ===
            `Snapshot ${snapshotId}; source ${sourceCommit}.\n\n${page.body}`.trimEnd()
        ) {
          this.wiki.store.put('managed-pages', page.pageId, current.digest)
          continue
        }
        const authorization = admissions?.get(page.pageId)
        const written = authorization
          ? await this.wiki.writeEvaluated(
              authorization.candidate,
              authorization.token,
              signal,
            )
          : await this.wiki.writeIfRevision(
              page.pageId,
              expected,
              page.title,
              `Snapshot ${snapshotId}; source ${sourceCommit}.\n\n${page.body}`,
              digest(
                JSON.stringify([
                  snapshotId,
                  page.pageId,
                  current?.digest ?? null,
                ]),
              ),
              undefined,
              false,
              signal,
              true,
            )
        if (written.kind === 'conflict')
          throw new LylflowError(
            'WIKI_CONFLICT',
            'Human revision preserved; resolve candidate ' +
              written.candidateId,
          )
        this.wiki.store.put('managed-pages', page.pageId, written.digest)
      }
      for (const removed of previous?.pages ?? [])
        if (!pages.some((page) => page.pageId === removed.pageId)) {
          const expected = this.wiki.store.get(
            'managed-pages',
            removed.pageId,
            z.string(),
          )
          if (expected) await this.wiki.remove(removed.pageId, expected, true)
          this.wiki.store.delete('managed-pages', removed.pageId)
        }
      signal.throwIfAborted()
      this.wiki.store.transaction(() => {
        this.wiki.store.put('wiki-snapshots', snapshotId, snapshot)
        this.wiki.store.put('wiki-active-snapshot', repoId, {
          version: 1,
          snapshotId,
        })
        this.wiki.store.put('wiki-builds', repoId, {
          version: 1,
          snapshotId,
          sourceCommit,
          phase: 'active',
          ownerTaskId: recovery?.taskId,
        })
        this.wiki.store.delete('wiki-projection', repoId)
      })
      return snapshot
    })
  }
  private async prune(repoId: string, incoming: number, incomingId: string) {
    const all: WikiSnapshot[] = []
    let cursor = ''
    for (;;) {
      const rows = this.wiki.store.page(
        'wiki-snapshots',
        cursor,
        32,
        Math.max(this.wiki.store.maxRecordBytes, this.limits.maxBuildBytes),
      )
      if (!rows.length) break
      for (const row of rows) {
        cursor = row.id
        const value = WikiSnapshot.parse(row.value)
        if (value.repoId === repoId && value.snapshotId !== incomingId)
          all.push(value)
      }
    }
    const refs = new Set<string>()
    cursor = ''
    for (;;) {
      const rows = this.wiki.store.page(
        'wiki-snapshot-refs',
        cursor,
        32,
        Math.max(this.wiki.store.maxRecordBytes, this.limits.maxBuildBytes),
      )
      if (!rows.length) break
      for (const row of rows) {
        cursor = row.id
        refs.add(
          z.object({ snapshotId: SnapshotId }).parse(row.value).snapshotId,
        )
      }
    }
    let bytes = all.reduce((sum, item) => sum + item.bytes, incoming)
    let count = all.length + 1
    for (const item of all.sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    )) {
      if (
        count <= this.limits.snapshotHistory &&
        bytes <= this.limits.snapshotBytes
      )
        break
      if (
        refs.has(item.snapshotId) ||
        this.active(repoId)?.snapshotId === item.snapshotId
      )
        continue
      await this.wiki.deleteSnapshot(repoId, item.snapshotId)
      this.wiki.store.delete('wiki-snapshots', item.snapshotId)
      count--
      bytes -= item.bytes
    }
    if (bytes > this.limits.snapshotBytes)
      throw new LylflowError(
        'WIKI_BUILD_LIMIT',
        'Retained snapshots exhaust disk budget; finish referencing tasks or increase snapshotBytes',
      )
  }
}
