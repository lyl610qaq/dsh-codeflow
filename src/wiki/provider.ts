/** Revision-aware Markdown provider with recoverable project writes. */
import {
  mkdir,
  open,
  rename,
  stat,
  writeFile,
  link,
  unlink,
  readFile,
  rm,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { SqliteStore } from '../sqlite-store.ts'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import { ProjectWriteQueue } from './write-queue.ts'
import { resolveProjectPath } from './layout.ts'
import type { ProjectCatalog } from './layout.ts'
import { parseDocument, stringify } from 'yaml'
import { PageId } from './types.ts'
import { AdmissionToken } from '../evaluation/admission.ts'
import type { EvaluationAdmission } from '../evaluation/admission.ts'
import type { Candidate } from '../evaluation/types.ts'
import { candidateDigest } from '../evaluation/rules.ts'
import {
  holdPageRevision,
  canIndexRevision,
} from '../evaluation/eligibility.ts'
export type WriteResult =
  | { kind: 'written'; id: string; digest: string; generation: number }
  | { kind: 'conflict'; candidateId: string }
const Metadata = z.object({
  id: z.string(),
  title: z.string(),
  digest: z.string(),
  bytes: z.number(),
  links: z.array(z.string()),
  pending: z.boolean().optional(),
  generation: z.number().int().nonnegative().default(0),
})
export interface WikiPage {
  id: string
  title: string
  body: string
  digest: string
  text?: string
  frontmatter?: Record<string, unknown>
  sources?: string[]
  truncated?: boolean
}
function decode(text: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
  const frontmatter = match
    ? z
        .record(z.string(), z.unknown())
        .parse(parseDocument(match[1]!).toJS({ maxAliasCount: 100 }))
    : {}
  const content = match ? text.slice(match[0].length) : text
  const lines = content.split('\n')
  const title =
    typeof frontmatter.title === 'string'
      ? frontmatter.title
      : (lines[0]?.replace(/^# /, '') ?? '')
  const body = content.startsWith('# ') ? lines.slice(2).join('\n') : content
  let decodedBody = body.trimEnd()
  if (frontmatter.lylflowBodyEncoding === 'exact-v1') {
    decodedBody = body
    if (body.endsWith('\n')) decodedBody = body.slice(0, -1)
  }
  return {
    title,
    frontmatter,
    body: decodedBody,
  }
}
/** Decode selected Markdown with the provider's frontmatter and heading rules.
 * @param text - Complete selected Markdown document.
 * @returns Parsed title, body and frontmatter.
 */
export function decodeWikiDocument(text: string) {
  return decode(text)
}

export class Wiki {
  private readonly queue: ProjectWriteQueue
  private readonly decisions: ProjectWriteQueue
  private readonly generations: ProjectWriteQueue
  constructor(
    readonly root: string,
    readonly store: SqliteStore,
    readonly limits: {
      maxBytes: number
      pageSize: number
      pageBytes?: number
      exclusive: boolean
      queuedWrites?: number
      historyVersions?: number
    },
    readonly catalog?: ProjectCatalog,
    public admission?: EvaluationAdmission,
  ) {
    this.queue = new ProjectWriteQueue(limits.queuedWrites ?? limits.pageSize)
    this.generations = new ProjectWriteQueue(
      limits.queuedWrites ?? limits.pageSize,
    )
    this.decisions = new ProjectWriteQueue(
      limits.queuedWrites ?? limits.pageSize,
    )
  }
  private get pageBytes() {
    return this.limits.pageBytes ?? this.store.maxRecordBytes
  }
  private async path(id: string): Promise<string> {
    if (
      !/^projects\/repo-\d+\/((sources|components|concepts|decisions|changes)\/[a-z0-9][a-z0-9/-]*|rules\/(schema|purpose))$/.test(
        id,
      )
    )
      throw new LylflowError('WIKI_ID', 'Invalid project page ID')
    const repo = /repo-(\d+)\//.exec(id)![1]!
    if (this.catalog) {
      const layout = await this.catalog.resolve(repo)
      if (id.includes('/rules/'))
        return resolveProjectPath(layout, 'root', id.split('/').at(-1) + '.md')
      return resolveProjectPath(
        layout,
        'wiki',
        id.split('/').slice(2).join('/') + '.md',
      )
    }
    return join(this.root, 'wiki', ...id.split('/')) + '.md'
  }
  /** Provider-owned immutable generation files never share the mutable page projection. */
  async snapshotFile(
    repo: string,
    snapshot: string,
    file: string,
    content?: string,
  ): Promise<string> {
    if (
      !/^\d+$/.test(repo) ||
      !/^[a-f0-9]{64}$/.test(snapshot) ||
      !/^[a-f0-9]{64}\.json$/.test(file)
    )
      throw new LylflowError('WIKI_ID', 'Invalid snapshot location')
    const layout = this.catalog
      ? await this.catalog.writable(repo)
      : {
          repoId: repo,
          version: 2 as const,
          migrating: false,
          root: join(this.root, 'projects', 'repo-' + repo),
          wiki: '',
          raw: '',
        }
    const path = await resolveProjectPath(
      layout,
      'root',
      'snapshots/' + snapshot + '/' + file,
    )
    if (content !== undefined) {
      await mkdir(dirname(path), { recursive: true })
      const temporary = path + '.tmp'
      await writeFile(temporary, content)
      try {
        try {
          await link(temporary, path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          if ((await readFile(path, 'utf8')) !== content)
            throw new LylflowError(
              'WIKI_SNAPSHOT_STALE',
              'Immutable snapshot content differs',
            )
        }
      } finally {
        await unlink(temporary)
      }
    }
    const info = await stat(path)
    if (info.size > this.limits.maxBytes)
      throw new LylflowError(
        'LIMIT',
        'Snapshot page exceeds provider byte budget',
      )
    return readFile(path, 'utf8')
  }
  /** Serialize complete generations on the provider shared by every stage. */
  snapshotOperation<T>(
    repo: string,
    signal: AbortSignal,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.generations.run(repo, signal, operation)
  }
  async deleteSnapshot(repo: string, snapshot: string): Promise<void> {
    if (!/^\d+$/.test(repo) || !/^[a-f0-9]{64}$/.test(snapshot))
      throw new LylflowError('WIKI_ID', 'Invalid snapshot location')
    const layout = this.catalog
      ? await this.catalog.writable(repo)
      : {
          repoId: repo,
          version: 2 as const,
          migrating: false,
          root: join(this.root, 'projects', 'repo-' + repo),
          wiki: '',
          raw: '',
        }
    const path = await resolveProjectPath(
      layout,
      'root',
      'snapshots/' + snapshot,
    )
    await rm(path, { recursive: true, force: true })
  }
  async read(id: string, internal = false): Promise<WikiPage | null> {
    const repo = /repo-(\d+)\//.exec(id)?.[1]
    if (
      !internal &&
      repo &&
      this.store.get('wiki-projection', repo, z.boolean())
    )
      throw new LylflowError(
        'WIKI_SYNCING',
        'Project pages are synchronizing; retry later',
      )
    const path = await this.path(id)
    let info
    try {
      info = await stat(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    if (info.size > this.limits.maxBytes)
      throw new LylflowError('LIMIT', 'Wiki page exceeds byte limit')
    const file = await open(path, 'r')
    try {
      const bytes = Buffer.alloc(this.limits.maxBytes + 1)
      const result = await file.read(bytes, 0, bytes.length, 0)
      if (result.bytesRead > this.limits.maxBytes)
        throw new LylflowError('LIMIT', 'Wiki page grew beyond byte limit')
      const text = bytes.subarray(0, result.bytesRead).toString('utf8')
      return {
        id,
        ...decode(text),
        text,
        digest: digest(text),
      }
    } finally {
      await file.close()
    }
  }
  listPage(repo: string, cursor: string, limit = this.limits.pageSize) {
    if (this.store.get('wiki-projection', repo, z.boolean()))
      throw new LylflowError(
        'WIKI_SYNCING',
        'Project pages are synchronizing; retry later',
      )
    const rows = this.store.page('pages:' + repo, cursor, limit, this.pageBytes)
    return {
      items: rows
        .map((row) => Metadata.parse(row.value))
        .filter((row) => !row.pending),
      nextCursor: rows.at(-1)?.id,
    }
  }
  async writeIfRevision(
    id: string,
    expected: string | undefined,
    title: string,
    body: string,
    operationId = digest(JSON.stringify([id, expected, title, body])),
    sourceText?: string,
    forceRevision = false,
    signal: AbortSignal = new AbortController().signal,
    managedRevision = false,
    evaluated?: AdmissionToken,
  ): Promise<WriteResult> {
    const repoId = /repo-(\d+)\//.exec(id)?.[1] ?? ''
    const operation = this.queue.run(repoId, signal, async () => {
      if (this.catalog) await this.catalog.writable(repoId)
      const operationKey = repoId + '/' + operationId
      const requestDigest = digest(
        JSON.stringify([id, expected, title, body, sourceText, forceRevision]),
      )
      const savedCandidateId = digest(JSON.stringify([repoId, operationId]))
      const savedCandidate = this.store.get(
        'conflicts:' + repoId,
        savedCandidateId,
        Conflict,
      )
      if (savedCandidate) {
        if (savedCandidate.inputDigest !== requestDigest)
          throw new LylflowError(
            'STALE',
            'Operation ID was reused with different input',
          )
        if (savedCandidate.evaluated && !this.limits.exclusive) {
          const file = await this.candidate(repoId, savedCandidateId)
          holdPageRevision(this.store, {
            repoId,
            pageId: id,
            allowedDigest: savedCandidate.evaluated.expectedDigest,
            allowedGeneration: savedCandidate.evaluated.expectedGeneration,
            operationId: savedCandidateId,
            blockedDigest: digest(file.text),
            reason:
              'Automatic conflict requires evaluated selection before external changes can be indexed.',
          })
        }
        return { kind: 'conflict' as const, candidateId: savedCandidateId }
      }
      const previous = this.store.get(
        'wiki-operations',
        operationKey,
        z.object({
          kind: z.literal('written'),
          id: z.string(),
          digest: z.string(),
          requestDigest: z.string(),
          generation: z.number().default(0),
        }),
      )
      if (previous) {
        if (previous.requestDigest !== requestDigest)
          throw new LylflowError(
            'STALE',
            'Operation ID was reused with different input',
          )
        await this.refreshProject(repoId)
        return {
          kind: previous.kind,
          id: previous.id,
          digest: previous.digest,
          generation: previous.generation,
        }
      }
      if (this.store.get('wiki-pending', id, z.unknown()))
        throw new LylflowError(
          'WIKI_RECOVERY_REQUIRED',
          'Restart the Host to recover this page before continuing',
        )
      const current = await this.read(id, true)
      let evaluationConflict = false
      if (evaluated) {
        if (!this.admission)
          throw new LylflowError(
            'EVALUATION_ADMISSION',
            'Evaluation admission is unavailable',
          )
        if (evaluated.pageId !== id)
          throw new LylflowError(
            'EVALUATION_ADMISSION',
            'Evaluation refers to another page',
          )
        const candidate = this.admission.store.candidate(
          evaluated.repoId,
          evaluated.candidateId,
        )
        if (
          !candidate ||
          candidateDigest({ ...candidate, title, body }) !==
            evaluated.candidateDigest ||
          (sourceText !== undefined &&
            (decode(sourceText).title !== title ||
              decode(sourceText).body !== body))
        )
          throw new LylflowError(
            'EVALUATION_ADMISSION',
            'Write content differs from the accepted candidate',
          )
        try {
          this.admission.assertCurrent(evaluated, current)
        } catch (error) {
          if (
            !(error instanceof LylflowError) ||
            error.code !== 'LYLFLOW_WIKI_CONFLICT'
          )
            throw error
          evaluationConflict = true
        }
        if (
          !evaluationConflict &&
          current?.title === title &&
          current.body === body &&
          this.store.get('pages:' + repoId, id, Metadata)?.digest ===
            current.digest
        ) {
          const result = {
            kind: 'written' as const,
            id,
            digest: current.digest,
            generation: this.store.get('wiki-generations', id, z.number()) ?? 0,
          }
          this.store.transaction(() => {
            this.admission!.bind(evaluated, result)
            this.store.put('wiki-operations', operationKey, {
              ...result,
              requestDigest,
            })
          })
          return result
        }
      }
      const now = new Date().toISOString()
      const sources = [...body.matchAll(/^Source (.+)$/gm)].map(
        (match) => match[1]!,
      )
      let text =
        sourceText ??
        '---\n' +
          stringify({
            tags: [],
            keywords: [],
            author: 'Lylflow',
            created: now,
            ...current?.frontmatter,
            ...(evaluated ? { lylflowBodyEncoding: 'exact-v1' } : {}),
            title,
            sources,
            updated: now,
          }) +
          '---\n# ' +
          title.replaceAll('\n', ' ') +
          '\n\n' +
          (evaluated ? body : body.trim()) +
          '\n'
      if (Buffer.byteLength(text) > this.limits.maxBytes)
        throw new LylflowError(
          'LIMIT',
          'Generated Wiki page exceeds byte limit',
        )
      const repo = /repo-(\d+)\//.exec(id)![1]!
      let hash = digest(text)
      if (
        evaluationConflict ||
        (current &&
          (current.digest !== expected ||
            (!this.limits.exclusive && !managedRevision))) ||
        (!current && expected !== undefined)
      ) {
        const candidateId = digest(JSON.stringify([repo, operationId]))
        const candidatePath = await this.conflictPath(repo, candidateId)
        try {
          await writeFile(candidatePath, text, { flag: 'wx' })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          const candidateFile = await open(candidatePath, 'r')
          let existing: string
          try {
            const bytes = Buffer.alloc(this.limits.maxBytes + 1)
            const result = await candidateFile.read(bytes, 0, bytes.length, 0)
            if (result.bytesRead > this.limits.maxBytes)
              throw new LylflowError(
                'LIMIT',
                'Saved conflict exceeds the page byte budget',
              )
            existing = bytes.subarray(0, result.bytesRead).toString('utf8')
          } finally {
            await candidateFile.close()
          }
          const decoded = decode(existing)
          const expectedBody = evaluated ? body : body.trim()
          let different =
            decoded.title !== title || decoded.body !== expectedBody
          if (sourceText !== undefined) different = existing !== sourceText
          if (different)
            throw new LylflowError(
              'STALE',
              'Operation ID has different candidate content',
            )
          text = existing
          hash = digest(existing)
        }
        this.store.transaction(() => {
          if (!this.store.get('conflicts:' + repo, candidateId, Conflict))
            this.store.put('conflicts:' + repo, candidateId, {
              candidateId,
              id,
              title,
              path: candidatePath,
              state: 'pending',
              expected: expected ?? null,
              inputDigest: requestDigest,
              evaluated,
              taskId: evaluated?.taskId,
            })
          if (evaluated && !this.limits.exclusive)
            holdPageRevision(this.store, {
              repoId: repo,
              pageId: id,
              allowedDigest: evaluated.expectedDigest,
              allowedGeneration: evaluated.expectedGeneration,
              operationId: candidateId,
              blockedDigest: hash,
              reason:
                'Automatic conflict requires evaluated selection before external changes can be indexed.',
            })
        })
        return { kind: 'conflict' as const, candidateId }
      }
      if (current?.digest === hash && !forceRevision) {
        const result = {
          kind: 'written' as const,
          id,
          digest: hash,
          generation: this.store.get('wiki-generations', id, z.number()) ?? 0,
        }
        this.store.put('wiki-operations', operationKey, {
          ...result,
          requestDigest,
          evaluated,
          canonicalDigest: evaluated?.candidateDigest,
        })
        return result
      }
      const links = [...body.matchAll(/\[\[([^\]]+)\]\]/g)].map(
        (match) => match[1]!.split('|')[0]!,
      )
      if (
        links.some(
          (target) =>
            !target.startsWith('projects/repo-' + repo + '/') ||
            !PageId.safeParse(target).success,
        )
      )
        throw new LylflowError(
          'CITATION',
          'Wiki links must refer to the same project',
        )
      const metadata = {
        id,
        title,
        digest: hash,
        bytes: Buffer.byteLength(text),
        links,
        generation:
          Math.max(
            this.store.get('pages:' + repo, id, Metadata)?.generation ?? 0,
            this.store.get('wiki-generations', id, z.number()) ?? 0,
          ) + 1,
      }
      signal.throwIfAborted()
      this.store.transaction(() => {
        this.store.put('pages:' + repo, id, { ...metadata, pending: true })
        this.store.put('wiki-pending', id, {
          expected,
          metadata,
          text,
          operationId,
          requestDigest,
          evaluated,
          canonicalDigest: evaluated?.candidateDigest,
        })
        if (current)
          this.store.put(
            'wiki-history:' + repo + ':' + digest(id),
            String(metadata.generation).padStart(12, '0') + '-' + operationId,
            {
              id: current.id,
              title: current.title,
              digest: current.digest,
              text:
                current.text ?? '# ' + current.title + '\n\n' + current.body,
            },
          )
      })
      const target = await this.path(id)
      await mkdir(dirname(target), { recursive: true })
      const temporary = target + '.' + randomUUID() + '.tmp'
      const file = await open(temporary, 'wx')
      try {
        await file.writeFile(text)
        await file.sync()
      } finally {
        await file.close()
      }
      if (current) await rename(temporary, target)
      else {
        try {
          await link(temporary, target)
        } finally {
          await unlink(temporary)
        }
      }
      this.finishPending(id, {
        metadata,
        operationId,
        requestDigest,
        evaluated,
      })
      await this.refreshProject(repo)
      const historyCollection = 'wiki-history:' + repo + ':' + digest(id)
      let excess =
        this.store.count(historyCollection) -
        (this.limits.historyVersions ?? this.limits.pageSize)
      while (excess > 0) {
        const rows = this.store.page(
          historyCollection,
          '',
          Math.min(excess, this.limits.pageSize),
          this.pageBytes,
        )
        for (const row of rows) {
          this.store.delete(historyCollection, row.id)
          excess--
        }
      }
      return {
        kind: 'written' as const,
        id,
        digest: hash,
        generation: metadata.generation,
      }
    })
    return operation
  }
  /** Automatic writers must supply Host authorization for the exact semantic content. */
  async writeEvaluated(
    candidate: Candidate,
    token: AdmissionToken,
    signal: AbortSignal,
  ): Promise<WriteResult> {
    if (
      !this.admission ||
      candidateDigest(candidate) !== token.candidateDigest ||
      candidate.candidateId !== token.candidateId ||
      candidate.taskId !== token.taskId ||
      candidate.repoId !== token.repoId ||
      candidate.pageId !== token.pageId ||
      candidate.expectedDigest !== token.expectedDigest ||
      candidate.expectedGeneration !== token.expectedGeneration
    )
      throw new LylflowError(
        'EVALUATION_ADMISSION',
        'Evaluated content differs from its authorization',
      )
    return this.writeIfRevision(
      candidate.pageId,
      candidate.expectedDigest ?? undefined,
      candidate.title,
      candidate.body,
      'evaluation-' + token.reportId,
      undefined,
      false,
      signal,
      this.limits.exclusive,
      token,
    )
  }
  /** Admit externally saved selection without changing its file bytes.
   * @param candidate - Evaluated content and observed baseline.
   * @param token - Host authorization for this exact candidate.
   * @param selectedText - Complete selected external document.
   * @param signal - Host-owned cancellation signal.
   * @returns Confirmed digest and recorded generation.
   */
  async confirmEvaluatedExternal(
    candidate: Candidate,
    token: AdmissionToken,
    selectedText: string,
    signal: AbortSignal,
  ): Promise<Extract<WriteResult, { kind: 'written' }>> {
    return this.queue.run(candidate.repoId, signal, async () => {
      if (
        this.limits.exclusive ||
        !this.admission ||
        candidateDigest(candidate) !== token.candidateDigest ||
        token.pageId !== candidate.pageId
      )
        throw new LylflowError(
          'EVALUATION_ADMISSION',
          'External confirmation has no matching evaluation authorization',
        )
      const current = await this.read(candidate.pageId, true)
      if (
        !current ||
        current.text !== selectedText ||
        current.title !== candidate.title ||
        current.body !== candidate.body
      )
        throw new LylflowError(
          'STALE',
          'External selection changed during evaluation; read and select its current revision',
        )
      const operationId = 'evaluation-' + token.reportId
      const operation = this.store.get(
        'wiki-operations',
        candidate.repoId + '/' + operationId,
        z.object({
          kind: z.literal('written'),
          id: z.string(),
          digest: z.string(),
          generation: z.number(),
        }),
      )
      if (operation) {
        this.admission.assertReport(token)
        if (
          operation.digest !== current.digest ||
          this.store.get('wiki-generations', candidate.pageId, z.number()) !==
            operation.generation
        )
          throw new LylflowError(
            'STALE',
            'Confirmed external revision changed before recovery',
          )
        return operation
      }
      this.admission.assertCurrent(token, current)
      const links = [...candidate.body.matchAll(/\[\[([^\]]+)\]\]/g)].map(
        (match) => match[1]!.split('|')[0]!,
      )
      if (
        links.some(
          (link) =>
            !link.startsWith('projects/repo-' + candidate.repoId + '/') ||
            !PageId.safeParse(link).success,
        )
      )
        throw new LylflowError(
          'CITATION',
          'Wiki links must refer to the same project',
        )
      signal.throwIfAborted()
      const metadata = {
        id: candidate.pageId,
        title: candidate.title,
        digest: current.digest,
        bytes: Buffer.byteLength(selectedText),
        links,
        generation:
          (this.store.get('wiki-generations', candidate.pageId, z.number()) ??
            0) + 1,
      }
      this.finishPending(candidate.pageId, {
        metadata,
        operationId,
        requestDigest: digest(selectedText),
        evaluated: token,
      })
      return {
        kind: 'written' as const,
        id: candidate.pageId,
        digest: metadata.digest,
        generation: metadata.generation,
      }
    })
  }
  /** Editor writes participate in the same revision serialization. */
  async write(id: string, title: string, body: string): Promise<string> {
    const current = await this.read(id)
    const result = await this.writeIfRevision(id, current?.digest, title, body)
    if (result.kind === 'conflict')
      throw new LylflowError(
        'WIKI_CONFLICT',
        'Page changed; candidate saved as ' + result.candidateId,
      )
    return result.id
  }
  async recover() {
    let deleteCursor = ''
    for (;;) {
      const rows = this.store.page(
        'wiki-deleting',
        deleteCursor,
        this.limits.pageSize,
        this.pageBytes,
      )
      if (!rows.length) break
      for (const row of rows) {
        const expected = z.string().parse(row.value)
        const current = await this.read(row.id, true)
        if (!current || current.digest === expected) {
          if (current) await unlink(await this.path(row.id))
          this.clearPage(row.id)
        }
        this.store.delete('wiki-deleting', row.id)
        deleteCursor = row.id
      }
    }
    let cursor = ''
    for (;;) {
      const page = this.store.page(
        'wiki-pending',
        cursor,
        this.limits.pageSize,
        this.pageBytes,
      )
      if (!page.length) break
      for (const row of page) {
        const pending = z
          .object({
            expected: z.string().optional(),
            metadata: Metadata,
            text: z.string(),
            operationId: z.string().optional(),
            requestDigest: z.string().optional(),
            evaluated: AdmissionToken.optional(),
            canonicalDigest: z.string().optional(),
          })
          .parse(row.value)
        const current = await this.read(row.id, true)
        if (pending.evaluated) {
          if (
            !this.admission ||
            pending.canonicalDigest !== pending.evaluated.candidateDigest
          )
            throw new LylflowError(
              'EVALUATION_ADMISSION',
              'Recovered intent has invalid evaluation metadata',
            )
          this.admission.assertReport(pending.evaluated)
          const candidate = this.admission.store.candidate(
            pending.evaluated.repoId,
            pending.evaluated.candidateId,
          )
          const decoded = decode(pending.text)
          if (
            !candidate ||
            digest(pending.text) !== pending.metadata.digest ||
            decoded.title !== candidate.title ||
            decoded.body !== candidate.body ||
            candidateDigest(candidate) !== pending.evaluated.candidateDigest
          )
            throw new LylflowError(
              'EVALUATION_ADMISSION',
              'Recovered file content differs from its accepted candidate',
            )
        } else if (
          this.admission &&
          current?.digest !== pending.metadata.digest
        ) {
          throw new LylflowError(
            'EVALUATION_LEGACY_PENDING',
            'Unpublished legacy write requires operator inspection and evaluation',
          )
        }
        const repo = /repo-(\d+)\//.exec(row.id)![1]!
        if (this.catalog && (await this.catalog.resolve(repo)).version === 1) {
          cursor = row.id
          continue
        }
        if (current?.digest !== pending.metadata.digest) {
          if (
            current?.digest !== pending.expected ||
            (current && !this.limits.exclusive)
          ) {
            const candidateId = digest(
              JSON.stringify([repo, pending.operationId ?? row.id]),
            )
            const path = await this.conflictPath(repo, candidateId)
            try {
              await writeFile(path, pending.text, { flag: 'wx' })
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
                throw error
              if ((await readFile(path, 'utf8')) !== pending.text)
                throw new LylflowError(
                  'STALE',
                  'Recovery candidate contains different content',
                )
            }
            this.store.transaction(() => {
              this.store.put('conflicts:' + repo, candidateId, {
                candidateId,
                id: row.id,
                title: pending.metadata.title,
                path,
                state: 'pending',
                expected: pending.expected ?? null,
                inputDigest: pending.requestDigest,
                ...(pending.evaluated
                  ? {
                      evaluated: pending.evaluated,
                      taskId: pending.evaluated.taskId,
                    }
                  : {}),
              })
              if (pending.evaluated && !this.limits.exclusive)
                holdPageRevision(this.store, {
                  repoId: repo,
                  pageId: row.id,
                  allowedDigest: pending.evaluated.expectedDigest,
                  allowedGeneration: pending.evaluated.expectedGeneration,
                  operationId: candidateId,
                  blockedDigest: pending.metadata.digest,
                  reason:
                    'Recovered external conflict requires evaluated selection.',
                })
              if (!pending.evaluated)
                this.store.delete('vectors:' + repo, row.id)
              this.store.delete('wiki-index', row.id)
              this.store.delete('wiki-pending', row.id)
              if (current) {
                const generation = pending.metadata.generation + 1
                this.store.put('pages:' + repo, row.id, {
                  id: row.id,
                  title: current.title,
                  digest: current.digest,
                  bytes: Buffer.byteLength(current.text ?? current.body),
                  links: [],
                  generation,
                })
                this.store.put('wiki-generations', row.id, generation)
                if (
                  !row.id.includes('/rules/') &&
                  canIndexRevision(
                    this.store,
                    repo,
                    row.id,
                    current.digest,
                    generation,
                  )
                )
                  this.store.put('wiki-index', row.id, {
                    repo,
                    id: row.id,
                    digest: current.digest,
                    generation,
                  })
              } else this.store.delete('pages:' + repo, row.id)
            })
            cursor = row.id
            continue
          }
          const target = await this.path(row.id)
          await mkdir(dirname(target), { recursive: true })
          const temporary = target + '.' + randomUUID() + '.tmp'
          const file = await open(temporary, 'wx')
          try {
            await file.writeFile(pending.text)
            await file.sync()
          } finally {
            await file.close()
          }
          if (current) await rename(temporary, target)
          else {
            try {
              await link(temporary, target)
            } finally {
              await unlink(temporary)
            }
          }
        }
        this.finishPending(row.id, pending)
        cursor = row.id
      }
    }
  }
  private async conflictPath(repo: string, candidateId: string) {
    const path = this.catalog
      ? await resolveProjectPath(
          await this.catalog.resolve(repo),
          'root',
          'conflicts/' + candidateId + '.md',
        )
      : join(this.root, 'conflicts', candidateId + '.md')
    await mkdir(dirname(path), { recursive: true })
    return path
  }
  private finishPending(
    id: string,
    pending: {
      metadata: z.infer<typeof Metadata>
      operationId?: string
      requestDigest?: string
      evaluated?: AdmissionToken
    },
  ) {
    const repo = /repo-(\d+)\//.exec(id)![1]!
    this.store.transaction(() => {
      if (pending.evaluated) {
        if (!this.admission)
          throw new LylflowError(
            'EVALUATION_ADMISSION',
            'Evaluation admission is unavailable during recovery',
          )
        this.admission.bind(pending.evaluated, pending.metadata)
      }
      this.store.put('pages:' + repo, id, pending.metadata)
      this.store.put('wiki-generations', id, pending.metadata.generation)
      this.store.delete('vectors:' + repo, id)
      if (
        !id.includes('/rules/') &&
        canIndexRevision(
          this.store,
          repo,
          id,
          pending.metadata.digest,
          pending.metadata.generation,
        )
      )
        this.store.put('wiki-index', id, {
          repo,
          id,
          digest: pending.metadata.digest,
          generation: pending.metadata.generation,
        })
      if (pending.operationId && pending.requestDigest)
        this.store.put('wiki-operations', repo + '/' + pending.operationId, {
          kind: 'written',
          id,
          digest: pending.metadata.digest,
          generation: pending.metadata.generation,
          requestDigest: pending.requestDigest,
        })
      this.store.put(
        'wiki-log:' + repo,
        pending.operationId ?? pending.metadata.digest,
        {
          id,
          digest: pending.metadata.digest,
          generation: pending.metadata.generation,
        },
      )
      this.store.delete('wiki-pending', id)
    })
  }
  /** Rebuild derived project files from bounded catalog and operation pages. */
  async refreshProject(repo: string): Promise<void> {
    if (!this.catalog) return
    const layout = await this.catalog.resolve(repo)
    if (layout.version !== 2) return
    await mkdir(layout.root, { recursive: true })
    for (const [name, collection] of [
      ['index.md', 'pages:' + repo],
      ['log.md', 'wiki-log:' + repo],
    ] as const) {
      const target = await resolveProjectPath(layout, 'root', name)
      const temporary = target + '.' + randomUUID() + '.tmp'
      const file = await open(temporary, 'wx')
      try {
        await file.writeFile(
          name === 'index.md' ? '# Project Wiki\n\n' : '# Wiki operations\n\n',
        )
        let cursor = ''
        for (;;) {
          const rows = this.store.page(
            collection,
            cursor,
            this.limits.pageSize,
            this.pageBytes,
          )
          if (!rows.length) break
          for (const row of rows) {
            const metadata = z
              .object({
                id: z.string(),
                digest: z.string(),
                pending: z.boolean().optional(),
              })
              .parse(row.value)
            if (!metadata.pending && !metadata.id.includes('/rules/'))
              await file.writeFile(
                name === 'index.md'
                  ? '- [[' + metadata.id + ']]\n'
                  : '- ' +
                      row.id +
                      ' ' +
                      metadata.id +
                      ' ' +
                      metadata.digest +
                      '\n',
              )
            cursor = row.id
          }
        }
        await file.sync()
      } finally {
        await file.close()
      }
      await rename(temporary, target)
    }
  }
  async close() {
    await this.generations.close()
    await this.decisions.close()
    await this.queue.close()
  }
  private clearPage(id: string) {
    const repo = /repo-(\d+)\//.exec(id)![1]!
    this.store.transaction(() => {
      this.store.delete('pages:' + repo, id)
      this.store.delete('vectors:' + repo, id)
      this.store.delete('wiki-deleting', id)
      this.store.delete('wiki-index', id)
      this.store.put(
        'wiki-generations',
        id,
        (this.store.get('wiki-generations', id, z.number()) ?? 0) + 1,
      )
    })
  }
  async remove(
    id: string,
    expected?: string,
    managedRevision = false,
  ): Promise<boolean> {
    const repo = /repo-(\d+)\//.exec(id)?.[1] ?? ''
    const operation = this.queue.run(
      repo,
      new AbortController().signal,
      async () => {
        if (this.catalog) await this.catalog.writable(repo)
        const current = await this.read(id, managedRevision)
        if (!current) return false
        if (expected !== undefined && expected !== current.digest)
          throw new LylflowError('STALE', 'Document revision changed')
        if (!this.limits.exclusive && !managedRevision)
          throw new LylflowError(
            'WIKI_CONFLICT',
            'External-edit roots require operator filesystem deletion',
          )
        this.store.transaction(() => {
          this.store.put('wiki-deleting', id, current.digest)
          this.store.put('wiki-trash:' + repo, id, {
            id: current.id,
            title: current.title,
            digest: current.digest,
            text: current.text ?? '# ' + current.title + '\n\n' + current.body,
          })
        })
        await unlink(await this.path(id))
        this.clearPage(id)
        await this.refreshProject(repo)
        return true
      },
    )
    return operation
  }

  async mutate(
    request: {
      kind: 'write-page' | 'write-rule' | 'restore'
      operationId: string
      id: string
      expectedDigest: string | null
      title: string
      text: string
      sourceText?: string
    },
    signal: AbortSignal,
  ) {
    signal.throwIfAborted()
    const document =
      request.sourceText === undefined
        ? { title: request.title, body: request.text }
        : decode(request.sourceText)
    return this.writeIfRevision(
      request.id,
      request.expectedDigest ?? undefined,
      document.title,
      document.body,
      request.operationId,
      request.sourceText,
      request.kind === 'restore',
      signal,
    )
  }

  conflicts(repo: string, cursor: string, limit: number) {
    const rows = this.store.page(
      'conflicts:' + repo,
      cursor,
      limit,
      this.pageBytes,
    )
    return {
      items: rows.map((row) => {
        const { path: _path, ...candidate } = Conflict.parse(row.value)
        return candidate
      }),
      nextCursor: rows.at(-1)?.id,
    }
  }

  async candidate(repo: string, candidateId: string) {
    const candidate = this.store.get('conflicts:' + repo, candidateId, Conflict)
    if (!candidate)
      throw new LylflowError('NOT_FOUND', 'Conflict candidate is unavailable')
    const file = await open(candidate.path, 'r')
    try {
      const buffer = Buffer.alloc(this.limits.maxBytes + 1)
      const result = await file.read(buffer, 0, buffer.length, 0)
      if (result.bytesRead > this.limits.maxBytes)
        throw new LylflowError(
          'LIMIT',
          'Conflict candidate exceeds the document limit',
        )
      return {
        candidateId,
        id: candidate.id,
        state: candidate.state,
        text: buffer.subarray(0, result.bytesRead).toString('utf8'),
        currentDigest: (await this.read(candidate.id, true))?.digest ?? null,
      }
    } finally {
      await file.close()
    }
  }

  history(repo: string, id: string, cursor: string, limit: number) {
    if (!id.startsWith('projects/repo-' + repo + '/'))
      throw new LylflowError('PROJECT', 'History belongs to another project')
    const rows = this.store.page(
      'wiki-history:' + repo + ':' + digest(id),
      cursor,
      limit,
      this.pageBytes,
    )
    return {
      items: rows.map((row) => {
        const page = SavedPage.parse(row.value)
        return {
          ts: row.id,
          id: page.id,
          title: page.title,
          digest: page.digest,
          size: Buffer.byteLength(page.text ?? page.body),
        }
      }),
      nextCursor: rows.at(-1)?.id,
    }
  }

  snapshot(repo: string, id: string, ts: string) {
    if (!id.startsWith('projects/repo-' + repo + '/'))
      throw new LylflowError('PROJECT', 'Snapshot belongs to another project')
    const page = this.store.get(
      'wiki-history:' + repo + ':' + digest(id),
      ts,
      SavedPage,
    )
    if (!page) throw new LylflowError('NOT_FOUND', 'Snapshot is unavailable')
    return page
  }
  trash(repo: string, id: string) {
    if (!id.startsWith('projects/repo-' + repo + '/'))
      throw new LylflowError('PROJECT', 'Trash belongs to another project')
    return this.store.get('wiki-trash:' + repo, id, SavedPage)
  }

  async resolveConflict(
    repo: string,
    candidateId: string,
    decision: {
      kind: 'accept' | 'reject' | 'merge'
      text?: string
      reason?: string
    },
    expected: string | null,
    operationId: string,
  ) {
    return this.decisions.run(repo, new AbortController().signal, async () => {
      const candidate = this.store.get(
        'conflicts:' + repo,
        candidateId,
        Conflict,
      )
      if (!candidate || !candidate.id.startsWith('projects/repo-' + repo + '/'))
        throw new LylflowError('PROJECT', 'Unknown project conflict')
      if (candidate.evaluated)
        throw new LylflowError(
          'EVALUATION_REQUIRED',
          'Automatic conflict selections must be queued for independent evaluation',
        )
      const requestDigest = digest(JSON.stringify([decision, expected]))
      if (candidate.state !== 'pending') {
        if (
          candidate.operationId === operationId &&
          candidate.requestDigest === requestDigest
        )
          return candidate
        throw new LylflowError('STALE', 'Conflict was already resolved')
      }
      if (decision.kind === 'reject') {
        if (!decision.reason?.trim())
          throw new LylflowError(
            'INPUT',
            'Record a reason for rejecting this knowledge write',
          )
        if (
          (await this.read(candidate.id, true))?.digest !==
          (expected ?? undefined)
        )
          throw new LylflowError(
            'STALE',
            'Page changed before the conflict decision',
          )
        const result = {
          ...candidate,
          state: 'rejected',
          operationId,
          requestDigest,
          reason: decision.reason,
        }
        this.recordDecision(repo, result)
        return result
      }
      const text = await readFile(candidate.path, 'utf8')
      const body = decision.kind === 'merge' ? decision.text : decode(text).body
      if (body === undefined)
        throw new LylflowError('INPUT', 'Merged text is required')
      let result:
        | { kind: 'written'; id: string; digest: string; generation: number }
        | { kind: 'conflict'; candidateId: string }
      if (!this.limits.exclusive) {
        const selected = decision.kind === 'accept' ? text : decision.text!
        result = await this.queue.run(
          repo,
          new AbortController().signal,
          async () => {
            const current = await this.read(candidate.id, true)
            if (
              !current ||
              current.digest !== expected ||
              current.digest !== digest(selected)
            )
              throw new LylflowError(
                'STALE',
                'Save the selected full Markdown externally, then read and confirm its current revision',
              )
            const metadata = {
              id: candidate.id,
              title: current.title,
              digest: current.digest,
              bytes: Buffer.byteLength(selected),
              links: [],
              generation:
                (this.store.get('wiki-generations', candidate.id, z.number()) ??
                  0) + 1,
            }
            this.finishPending(candidate.id, { metadata })
            return {
              kind: 'written' as const,
              id: candidate.id,
              digest: current.digest,
              generation: metadata.generation,
            }
          },
        )
      } else
        result = await this.writeIfRevision(
          candidate.id,
          expected ?? undefined,
          candidate.title,
          body,
          operationId,
          decision.kind === 'accept' ? text : decision.text,
        )
      if (result.kind === 'conflict')
        throw new LylflowError(
          'STALE',
          'Page changed. Read its current revision before resolving.',
        )
      const resolved = {
        ...candidate,
        state: 'accepted',
        operationId,
        requestDigest,
        acceptedDigest: result.digest,
        acceptedGeneration: result.generation,
      }
      await this.refreshProject(repo)
      this.recordDecision(repo, resolved)
      return resolved
    })
  }

  linkConflict(repo: string, candidateId: string, taskId: string) {
    const candidate = this.store.get('conflicts:' + repo, candidateId, Conflict)
    if (!candidate)
      throw new LylflowError('NOT_FOUND', 'Conflict candidate is missing')
    this.store.put('conflicts:' + repo, candidateId, { ...candidate, taskId })
  }

  /** Finalize a durable evaluated selection without rewriting externally owned files.
   * @param repo - Owning project identity.
   * @param candidateId - Original provider conflict identity.
   * @param result - Terminal evaluation outcome and report reference.
   */
  async finalizeEvaluatedConflict(
    repo: string,
    candidateId: string,
    result: {
      state: 'accepted' | 'quality_rejected' | 'operator_rejected'
      reportId: string
      operationId: string
      digest?: string
      generation?: number
      reason?: string
    },
  ): Promise<void> {
    const candidate = this.store.get('conflicts:' + repo, candidateId, Conflict)
    if (!candidate || !candidate.id.startsWith('projects/repo-' + repo + '/'))
      throw new LylflowError('PROJECT', 'Unknown project conflict')
    if (
      !['pending', 'evaluating'].includes(candidate.state) &&
      candidate.operationId !== result.operationId
    )
      throw new LylflowError(
        'STALE',
        'Conflict was resolved by another operation',
      )
    this.store.put('conflicts:' + repo, candidateId, {
      ...candidate,
      state: result.state,
      reportId: result.reportId,
      operationId: result.operationId,
      acceptedDigest: result.digest,
      acceptedGeneration: result.generation,
      reason: result.reason,
    })
    if (result.state !== 'accepted' && this.limits.exclusive)
      await rm(candidate.path, { force: true })
    this.store.delete('wiki-conflict-resume', candidateId)
  }

  private recordDecision(repo: string, candidate: z.infer<typeof Conflict>) {
    this.store.transaction(() => {
      this.store.put('conflicts:' + repo, candidate.candidateId, candidate)
      if (candidate.taskId)
        this.store.put('wiki-conflict-resume', candidate.candidateId, {
          repo,
          candidateId: candidate.candidateId,
        })
    })
  }

  async resumeConflicts(): Promise<boolean> {
    for (const row of this.store.page(
      'wiki-conflict-resume',
      '',
      this.limits.pageSize,
      this.pageBytes,
    )) {
      const ref = z
        .object({ repo: z.string(), candidateId: z.string() })
        .parse(row.value)
      const candidate = this.store.get(
        'conflicts:' + ref.repo,
        ref.candidateId,
        Conflict,
      )
      const task = candidate?.taskId
        ? this.store.task(candidate.taskId)
        : undefined
      if (candidate?.evaluated) {
        this.store.delete('wiki-conflict-resume', row.id)
        continue
      }
      if (
        !candidate ||
        !task ||
        ['completed', 'cancelled'].includes(task.state)
      ) {
        this.store.delete('wiki-conflict-resume', row.id)
        continue
      }
      if (task.state !== 'blocked') continue
      const rejected = candidate.state === 'rejected'
      const current = await this.read(candidate.id, true)
      const generation = this.store.get(
        'wiki-generations',
        candidate.id,
        z.number(),
      )
      if (
        !rejected &&
        (!candidate.acceptedDigest ||
          current?.digest !== candidate.acceptedDigest ||
          generation !== candidate.acceptedGeneration)
      ) {
        this.store.save(
          {
            ...task,
            error:
              'Page changed after the accepted conflict decision. Review the current page before retrying knowledge compilation.',
            revision: task.revision + 1,
          },
          task.revision,
        )
        this.store.delete('wiki-conflict-resume', row.id)
        return true
      }
      if (!rejected && current) {
        const compilation = this.store.get(
          'compilations',
          candidate.id,
          z.record(z.string(), z.unknown()),
        )
        if (compilation)
          this.store.put('compilations', candidate.id, {
            ...compilation,
            written: current.digest,
          })
        this.store.put('managed-pages', candidate.id, current.digest)
      }
      this.store.save(
        {
          ...task,
          state: rejected ? 'cancelled' : (task.resumeAt ?? 'writing_wiki'),
          attempts: 0,
          nextAt: 0,
          revision: task.revision + 1,
          evidence: {
            ...task.evidence,
            knowledgeOutcome: rejected ? 'rejected' : 'resumed',
            ...(!rejected
              ? {
                  wikiResolution: {
                    id: candidate.id,
                    digest: candidate.acceptedDigest,
                    generation: candidate.acceptedGeneration,
                  },
                }
              : {}),
          },
        },
        task.revision,
      )
      this.store.delete('wiki-conflict-resume', row.id)
      return true
    }
    return false
  }
}

const SavedPage = z
  .object({
    id: z.string(),
    title: z.string(),
    body: z.string().optional(),
    digest: z.string(),
    text: z.string().optional(),
    frontmatter: z.record(z.string(), z.unknown()).optional(),
  })
  .transform((page) => ({
    ...page,
    body: page.body ?? (page.text ? decode(page.text).body : ''),
  }))
const Conflict = z.object({
  candidateId: z.string(),
  id: z.string(),
  title: z.string(),
  path: z.string(),
  expected: z.string().nullable(),
  state: z.string(),
  operationId: z.string().optional(),
  requestDigest: z.string().optional(),
  inputDigest: z.string().optional(),
  taskId: z.string().optional(),
  reason: z.string().optional(),
  acceptedDigest: z.string().optional(),
  acceptedGeneration: z.number().optional(),
  evaluated: AdmissionToken.optional(),
  reportId: z.string().optional(),
})
