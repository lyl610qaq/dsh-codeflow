/** Durable intake for verified GitHub notifications and manual reconciliation. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { SqliteStore } from '../sqlite-store.ts'
import type { Config } from '../config.ts'
import { LylflowError } from '../error.ts'
import { digest } from '../ids.ts'

const delivery = z.object({
  sourceId: z.string(),
  projectId: z.string(),
  repoId: z.string(),
  delivery: z.string(),
  event: z.enum(['issues', 'pull_request', 'push', 'check_suite']),
  action: z.string(),
  number: z.number().int().positive().optional(),
  ref: z.string().optional(),
  sha: z.string().optional(),
  digest: z.string(),
  branch: z.string().optional(),
  manual: z.boolean().optional(),
  actor: z.string().optional(),
  reason: z.string().optional(),
})

/** Routing metadata for verified deliveries. The signed payload stays outside the inbox. */
export type Delivery = z.infer<typeof delivery>

type Limits = Config['github']['delivery']

const state = z.enum([
  'pending',
  'processing',
  'retry_wait',
  'applied',
  'ignored',
  'dead',
])
const summary = delivery.omit({ actor: true, reason: true, digest: true })
const status = z.object({
  pending: z.number(),
  processing: z.number(),
  retryWait: z.number(),
  dead: z.number(),
  applied: z.number(),
  ignored: z.number(),
  lastReceivedAt: z.number().nullable(),
  lastSuccessAt: z.number().nullable(),
  oldestPendingAt: z.number().nullable(),
  lastManualAt: z.number().nullable(),
  lastErrorCode: z.string().nullable(),
  taskId: z.string().nullable(),
})

/** One consumer instance per exclusive Host, backed by the same database as business signals. */
export class GitHubInbox {
  private lastRepo?: string
  private readonly owner = randomUUID()
  constructor(
    private readonly store: SqliteStore,
    private readonly limits: Limits,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  /** Retire resolved rows and their audits only. Each table has a row ceiling and both share the byte budget. */
  private fits(bytes: number, now: number, audit = false) {
    this.store
      .prepare(
        "DELETE FROM github_deliveries WHERE state IN ('applied','ignored') AND updatedAt<?",
      )
      .run(now - this.limits.retentionMs)
    const usage = this.store
      .prepare(
        `SELECT count(*) AS deliveries,
      (SELECT count(*) FROM github_delivery_actions) AS actions,
      coalesce(sum(bytes),0)+(SELECT coalesce(sum(bytes),0) FROM github_delivery_actions) AS bytes
      FROM github_deliveries`,
      )
      .get()!
    return (
      Number(audit ? usage.actions : usage.deliveries) <
        this.limits.maxRecords &&
      Number(usage.bytes) + bytes <= this.limits.maxBytes
    )
  }

  /** Detect conflicting reuses of a GUID even if the new action would otherwise be ignored. */
  prior(
    sourceId: string,
    repoId: string,
    id: string,
    event: string,
    digest: string,
  ) {
    const existing = this.store
      .prepare(
        `SELECT json_extract(data,'$.event') AS event,json_extract(data,'$.digest') AS digest
        FROM github_deliveries WHERE sourceId=? AND repoId=? AND delivery=?`,
      )
      .get(sourceId, repoId, id)
    if (existing)
      return existing.event === event && existing.digest === digest
        ? 'duplicate'
        : 'conflict'
  }

  /** Identify retries before retention or capacity checks, even at the hard limit. */
  enqueue(input: Delivery): 'accepted' | 'duplicate' | 'conflict' | 'full' {
    const d = delivery.parse(input)
    return this.store.transaction(() => {
      const prior = this.prior(
        d.sourceId,
        d.repoId,
        d.delivery,
        d.event,
        d.digest,
      )
      if (prior) return prior
      const now = this.now(),
        data = JSON.stringify(d)
      // Reserve lifecycle fields up front so processing never needs additional quota.
      const bytes = Buffer.byteLength(data) + 320
      if (!this.fits(bytes, now)) return 'full'
      const objectKey = digest(
        JSON.stringify([
          d.sourceId,
          d.repoId,
          d.projectId,
          d.event,
          d.event === 'push' ? d.ref : d.number,
        ]),
      )
      if (d.event === 'push' && !d.manual && d.action !== 'deleted') {
        this.store
          .prepare(
            `UPDATE github_deliveries SET state='ignored',updatedAt=?,nextAt=NULL
          WHERE id IN (SELECT seq FROM github_signals WHERE objectKey=? AND settled=0)
          AND state='pending' AND attempts=0 AND json_extract(data,'$.manual') IS NOT 1
          AND json_extract(data,'$.action')!='deleted'`,
          )
          .run(now, objectKey)
      }
      const inserted = this.store
        .prepare(
          `INSERT INTO github_deliveries(data,bytes,receivedAt,updatedAt,state,nextAt)
        VALUES(?,?,?,?,'pending',?)`,
        )
        .run(data, bytes, now, now, now)
      this.store
        .prepare('INSERT INTO github_signals(seq,objectKey) VALUES(?,?)')
        .run(inserted.lastInsertRowid, objectKey)
      return 'accepted'
    })
  }

  /** Rotate repositories and consume each object's durable sequence in order. */
  claim():
    | (Delivery & {
        id: string
        lease: string
        attempts: number
        roundAttempts: number
      })
    | undefined {
    return this.store.transaction(() => {
      const now = this.now(),
        lease = this.owner + ':' + randomUUID()
      const row = this.store
        .prepare(
          `UPDATE github_deliveries SET state='processing',lease=?,updatedAt=?,nextAt=NULL,
        attempts=attempts+1,roundAttempts=roundAttempts+1 WHERE id=(
          SELECT d.id FROM github_deliveries d JOIN github_signals s ON s.seq=d.id
          WHERE d.state IN ('pending','retry_wait') AND d.nextAt<=?
          AND NOT EXISTS (SELECT 1 FROM github_signals prev WHERE prev.objectKey=s.objectKey AND prev.settled=0 AND prev.seq<s.seq)
          ORDER BY (d.repoId<=?),d.repoId,d.nextAt,d.id LIMIT 1
        ) RETURNING id,data,attempts,roundAttempts`,
        )
        .get(lease, now, now, this.lastRepo ?? '')
      if (!row) return undefined
      const data = delivery.parse(JSON.parse(String(row.data)))
      this.lastRepo = data.repoId
      return {
        ...data,
        id: String(row.id),
        lease,
        attempts: Number(row.attempts),
        roundAttempts: Number(row.roundAttempts),
      }
    })
  }

  /** Single conditional write, safe inside the transaction that registers a signal. */
  complete(
    id: string,
    lease: string,
    outcome: 'applied' | 'ignored',
    taskId?: string,
  ): void {
    if (taskId && Buffer.byteLength(taskId) > 128)
      throw new LylflowError('LIMIT', 'Task ID exceeds inbox reservation')
    const changes = this.store
      .prepare(
        `UPDATE github_deliveries SET state=?,updatedAt=?,taskId=?,lease=NULL,errorCode=NULL
      WHERE id=? AND state='processing' AND lease=?`,
      )
      .run(outcome, this.now(), taskId ?? null, id, lease).changes
    if (!changes) throw new LylflowError('STALE', 'Delivery lease expired')
  }

  /** A missing retry time marks a permanent failure. Server deadlines override shorter local backoff. */
  fail(id: string, lease: string, code: string, retryAt?: number): void {
    this.store.transaction(() => {
      const row = this.store
        .prepare(
          "SELECT roundAttempts FROM github_deliveries WHERE id=? AND state='processing' AND lease=?",
        )
        .get(id, lease)
      if (!row) throw new LylflowError('STALE', 'Delivery lease expired')
      const now = this.now(),
        attempt = Number(row.roundAttempts)
      let nextAt: number | null = null
      if (
        retryAt !== undefined &&
        Number.isSafeInteger(retryAt) &&
        attempt < this.limits.maxAttempts
      ) {
        const max = Math.min(
          this.limits.maxBackoffMs,
          this.limits.initialBackoffMs * 2 ** (attempt - 1),
        )
        nextAt = Math.max(
          retryAt,
          now + Math.ceil((max * (1 + this.random())) / 2),
        )
      }
      const safeCode = /^[A-Za-z0-9_.-]{1,64}$/.test(code)
        ? code
        : 'GITHUB_ERROR'
      this.store
        .prepare(
          `UPDATE github_deliveries SET state=?,nextAt=?,updatedAt=?,lease=NULL,errorCode=?
        WHERE id=? AND lease=?`,
        )
        .run(
          nextAt === null ? 'dead' : 'retry_wait',
          nextAt,
          now,
          safeCode,
          id,
          lease,
        )
    })
  }

  /** Run after acquiring exclusive Host ownership. Abandoned attempts still count. */
  recover(): void {
    const now = this.now()
    this.store
      .prepare(
        `UPDATE github_deliveries SET
      state=CASE WHEN roundAttempts>=? THEN 'dead' ELSE 'pending' END,
      nextAt=CASE WHEN roundAttempts>=? THEN NULL ELSE ? END,
      updatedAt=?,lease=NULL,errorCode=CASE WHEN state='processing' THEN 'INTERRUPTED' ELSE errorCode END
      WHERE (state='processing' AND lease NOT LIKE ?) OR
        (state IN ('pending','retry_wait') AND roundAttempts>=?)`,
      )
      .run(
        this.limits.maxAttempts,
        this.limits.maxAttempts,
        now,
        now,
        this.owner + ':%',
        this.limits.maxAttempts,
      )
  }

  /** Replay a quarantined delivery once per operation key, preserving cumulative attempts. */
  replay(
    repoId: string,
    id: string,
    actor: string,
    reason: string,
    key: string,
    expectedAttempts?: number,
  ): boolean {
    if (
      !/^[1-9]\d*$/.test(id) ||
      !actor.trim() ||
      !reason.trim() ||
      !key.trim()
    )
      return false
    return this.store.transaction(() => {
      const prior = this.store
        .prepare(
          'SELECT deliveryId,actor,reason FROM github_delivery_actions WHERE repoId=? AND operation=?',
        )
        .get(repoId, key)
      if (prior)
        return (
          String(prior.deliveryId) === id &&
          prior.actor === actor &&
          prior.reason === reason
        )
      const row = this.store
        .prepare(
          "SELECT attempts,replayCount FROM github_deliveries WHERE repoId=? AND id=? AND state='dead'",
        )
        .get(repoId, id)
      if (
        !row ||
        (expectedAttempts !== undefined && row.attempts !== expectedAttempts)
      )
        return false
      const now = this.now()
      const bytes =
        Buffer.byteLength(JSON.stringify([repoId, id, actor, reason, key])) + 32
      if (!this.fits(bytes, now, true)) return false
      this.store
        .prepare(
          `INSERT INTO github_delivery_actions(repoId,operation,deliveryId,actor,reason,createdAt,replay,bytes)
        VALUES(?,?,?,?,?,?,?,?)`,
        )
        .run(
          repoId,
          key,
          id,
          actor,
          reason,
          now,
          Number(row.replayCount) + 1,
          bytes,
        )
      this.store
        .prepare(
          `UPDATE github_deliveries SET state='pending',roundAttempts=0,nextAt=?,updatedAt=?,errorCode=NULL,
        replayCount=replayCount+1 WHERE id=?`,
        )
        .run(now, now, id)
      return true
    })
  }

  /** Newest first, with an exclusive cursor stable across admission and cleanup. */
  list(repoId: string, limit: number, cursor?: string) {
    const before =
      cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(cursor)
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      !Number.isSafeInteger(before) ||
      before < 1
    )
      throw new LylflowError('LIMIT', 'Invalid delivery page')
    const size = Math.min(limit, this.limits.maxRecords)
    const rows = this.store
      .prepare(
        `SELECT id,data,state,attempts,roundAttempts,nextAt,receivedAt,updatedAt,errorCode,taskId,replayCount
      FROM github_deliveries WHERE repoId=? AND id<? ORDER BY id DESC LIMIT ?`,
      )
      .all(repoId, before, size + 1)
    const items = rows.slice(0, size).map((row) => {
      return {
        ...summary.parse(JSON.parse(String(row.data))),
        id: String(row.id),
        state: state.parse(row.state),
        attempts: Number(row.attempts),
        roundAttempts: Number(row.roundAttempts),
        nextAt: row.nextAt === null ? undefined : Number(row.nextAt),
        receivedAt: Number(row.receivedAt),
        updatedAt: Number(row.updatedAt),
        errorCode: row.errorCode === null ? undefined : String(row.errorCode),
        taskId: row.taskId === null ? undefined : String(row.taskId),
        replayCount: Number(row.replayCount),
      }
    })
    return {
      items,
      nextCursor: rows.length > items.length ? items.at(-1)?.id : undefined,
    }
  }

  /** Repository-local operational counts and timestamps in milliseconds. */
  status(repoId: string) {
    const row = this.store
      .prepare(
        `SELECT
      count(*) FILTER(WHERE state='pending') AS pending,count(*) FILTER(WHERE state='processing') AS processing,
      count(*) FILTER(WHERE state='retry_wait') AS retryWait,count(*) FILTER(WHERE state='dead') AS dead,
      count(*) FILTER(WHERE state='applied') AS applied,count(*) FILTER(WHERE state='ignored') AS ignored,
      max(receivedAt) AS lastReceivedAt,max(updatedAt) FILTER(WHERE state='applied') AS lastSuccessAt,
      min(receivedAt) FILTER(WHERE state IN ('pending','processing','retry_wait')) AS oldestPendingAt,
      max(receivedAt) FILTER(WHERE json_extract(data,'$.manual')=1) AS lastManualAt,
      (SELECT errorCode FROM github_deliveries WHERE repoId=? AND errorCode IS NOT NULL ORDER BY updatedAt DESC,id DESC LIMIT 1) AS lastErrorCode,
      (SELECT taskId FROM github_deliveries WHERE repoId=? AND taskId IS NOT NULL ORDER BY updatedAt DESC,id DESC LIMIT 1) AS taskId
      FROM github_deliveries WHERE repoId=?`,
      )
      .get(repoId, repoId, repoId)!
    return status.parse(row)
  }
}
