/** Revision-aware Eli Markdown provider with bounded catalog reads. */
import {
  mkdir,
  open,
  rename,
  stat,
  writeFile,
  link,
  unlink,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { SqliteStore } from '../sqlite-store.ts'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
const Metadata = z.object({
  id: z.string(),
  title: z.string(),
  digest: z.string(),
  bytes: z.number(),
  links: z.array(z.string()),
  pending: z.boolean().optional(),
})
export interface WikiPage {
  id: string
  title: string
  body: string
  digest: string
}
export class Wiki {
  private chain: Promise<unknown> = Promise.resolve()
  constructor(
    readonly root: string,
    readonly store: SqliteStore,
    readonly limits: { maxBytes: number; pageSize: number; exclusive: boolean },
  ) {}
  private path(id: string): string {
    if (
      !/^projects\/repo-\d+\/(sources|components|concepts|decisions|changes)\/[a-z0-9][a-z0-9/-]*$/.test(
        id,
      )
    )
      throw new LylflowError('WIKI_ID', 'Invalid project page ID')
    return join(this.root, 'wiki', ...id.split('/')) + '.md'
  }
  async read(id: string): Promise<WikiPage | null> {
    const path = this.path(id)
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
      const lines = text.split('\n')
      return {
        id,
        title: lines[0]?.replace(/^# /, '') ?? id,
        body: lines.slice(2).join('\n').trimEnd(),
        digest: digest(text),
      }
    } finally {
      await file.close()
    }
  }
  listPage(repo: string, cursor: string, limit = this.limits.pageSize) {
    return this.store
      .page('pages:' + repo, cursor, limit, this.store.maxRecordBytes * limit)
      .map((row) => Metadata.parse(row.value))
      .filter((row) => !row.pending)
  }
  async writeIfRevision(
    id: string,
    expected: string | undefined,
    title: string,
    body: string,
  ): Promise<
    | { kind: 'written'; id: string; digest: string }
    | { kind: 'conflict'; candidateId: string }
  > {
    const operation = this.chain.then(async () => {
      const current = await this.read(id)
      const text =
        '# ' + title.replaceAll('\n', ' ') + '\n\n' + body.trim() + '\n'
      if (Buffer.byteLength(text) > this.limits.maxBytes)
        throw new LylflowError(
          'LIMIT',
          'Generated Wiki page exceeds byte limit',
        )
      const repo = /repo-(\d+)\//.exec(id)![1]!
      const hash = digest(text)
      if (current?.digest === hash)
        return { kind: 'written' as const, id, digest: hash }
      if (
        (current && (current.digest !== expected || !this.limits.exclusive)) ||
        (!current && expected !== undefined)
      ) {
        const candidateId = randomUUID()
        await mkdir(join(this.root, 'conflicts'), { recursive: true })
        await writeFile(
          join(this.root, 'conflicts', candidateId + '.md'),
          text,
          { flag: 'wx' },
        )
        return { kind: 'conflict' as const, candidateId }
      }
      const links = [...body.matchAll(/\[\[([^\]]+)\]\]/g)].map(
        (match) => match[1]!,
      )
      if (
        links.some(
          (target) => !target.startsWith('projects/repo-' + repo + '/'),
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
      }
      this.store.transaction(() => {
        this.store.put('pages:' + repo, id, { ...metadata, pending: true })
        this.store.put('wiki-pending', id, { expected, metadata, text })
      })
      const target = this.path(id)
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
      this.store.transaction(() => {
        this.store.put('pages:' + repo, id, metadata)
        this.store.delete('wiki-pending', id)
      })
      return { kind: 'written' as const, id, digest: hash }
    })
    this.chain = operation.catch(() => undefined)
    return operation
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
        this.store.maxRecordBytes * this.limits.pageSize,
      )
      if (!rows.length) break
      for (const row of rows) {
        const expected = z.string().parse(row.value)
        const current = await this.read(row.id)
        if (!current || current.digest === expected) {
          if (current) await unlink(this.path(row.id))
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
        this.store.maxRecordBytes * this.limits.pageSize,
      )
      if (!page.length) break
      for (const row of page) {
        const pending = z
          .object({
            expected: z.string().optional(),
            metadata: Metadata,
            text: z.string(),
          })
          .parse(row.value)
        const current = await this.read(row.id)
        if (current?.digest === pending.metadata.digest)
          this.store.put(
            'pages:' + /repo-(\d+)\//.exec(row.id)![1]!,
            row.id,
            pending.metadata,
          )
        else {
          const result = await this.writeIfRevision(
            row.id,
            pending.expected,
            pending.metadata.title,
            pending.text.split('\n').slice(2).join('\n'),
          )
          if (result.kind === 'conflict') {
            const collection = 'pages:' + /repo-(\d+)\//.exec(row.id)![1]!
            if (current)
              this.store.put(collection, row.id, {
                ...pending.metadata,
                digest: current.digest,
                pending: false,
              })
            else this.store.delete(collection, row.id)
          }
        }
        this.store.delete('wiki-pending', row.id)
        cursor = row.id
      }
    }
  }
  async close() {
    await this.chain
  }
  private clearPage(id: string) {
    const repo = /repo-(\d+)\//.exec(id)![1]!
    this.store.transaction(() => {
      this.store.delete('pages:' + repo, id)
      this.store.delete('vectors:' + repo, id)
      this.store.delete('wiki-deleting', id)
    })
  }
  async remove(id: string): Promise<boolean> {
    const operation = this.chain.then(async () => {
      const current = await this.read(id)
      if (!current) return false
      if (!this.limits.exclusive)
        throw new LylflowError(
          'WIKI_CONFLICT',
          'External-edit roots require operator filesystem deletion',
        )
      this.store.put('wiki-deleting', id, current.digest)
      await unlink(this.path(id))
      this.clearPage(id)
      return true
    })
    this.chain = operation.catch(() => undefined)
    return operation
  }
}
