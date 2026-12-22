/** Paged SQLite persistence. Synchronous transactions serialize one Host's admissions. */
import { DatabaseSync, backup } from 'node:sqlite'
import { mkdirSync, existsSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { Task, State } from './store.ts'
import { LylflowError } from './error.ts'
/** Monotonic plugin database generation; earlier runtimes reject newer records. */
export const SCHEMA_VERSION = 6

export class SqliteStore {
  private readonly db: DatabaseSync
  constructor(
    path: string,
    readonly maxRecordBytes = 1_048_576,
    cacheKiB = 4096,
  ) {
    if (!Number.isSafeInteger(cacheKiB) || cacheKiB < 1)
      throw new LylflowError(
        'CONFIG',
        'SQLite cache budget must be a positive integer',
      )
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    const version = Number(
      this.db.prepare('PRAGMA user_version').get()?.user_version,
    )
    if (version > SCHEMA_VERSION) {
      this.db.close()
      throw new LylflowError(
        'VERSION',
        'Database was written by a newer plugin',
      )
    }
    try {
      if (version >= 1 && version < SCHEMA_VERSION && path !== ':memory:') {
        const backup = path + '.v' + version + '-backup.sqlite'
        if (!existsSync(backup)) {
          const temporary = backup + '.' + crypto.randomUUID() + '.tmp'
          this.db.prepare('VACUUM INTO ?').run(temporary)
          renameSync(temporary, backup)
        }
        const reader = new DatabaseSync(backup, { readOnly: true })
        try {
          if (
            reader.prepare('PRAGMA user_version').get()?.user_version !==
              version ||
            reader.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
            !reader
              .prepare(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='records'",
              )
              .get()
          )
            throw new LylflowError(
              'BACKUP',
              'The v' + version + ' database backup is invalid',
            )
        } finally {
          reader.close()
        }
      }
      this.db.exec(
        'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA cache_size=-' +
          cacheKiB +
          ';',
      )
      this.transaction(() =>
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS records (collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(collection,id)) STRICT;
      CREATE TABLE IF NOT EXISTS active_imports (repo TEXT PRIMARY KEY, id TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS runnable_tasks ON records(json_extract(value,'$.nextAt'),id) WHERE collection='tasks' AND json_extract(value,'$.state') NOT IN ('completed','blocked','cancelled');
      CREATE INDEX IF NOT EXISTS project_task_states ON records(json_extract(value,'$.target.repoId'),json_extract(value,'$.state')) WHERE collection='tasks';
      CREATE TABLE IF NOT EXISTS github_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        data TEXT NOT NULL,
        sourceId TEXT AS (json_extract(data,'$.sourceId')),
        repoId TEXT AS (json_extract(data,'$.repoId')),
        delivery TEXT AS (json_extract(data,'$.delivery')),
        bytes INTEGER NOT NULL,
        receivedAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','processing','retry_wait','applied','ignored','dead')),
        nextAt INTEGER, lease TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, roundAttempts INTEGER NOT NULL DEFAULT 0,
        replayCount INTEGER NOT NULL DEFAULT 0, errorCode TEXT, taskId TEXT,
        UNIQUE(sourceId,repoId,delivery)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS github_due ON github_deliveries(nextAt,id) WHERE state IN ('pending','retry_wait');
      CREATE INDEX IF NOT EXISTS github_history ON github_deliveries(repoId,id);
      CREATE INDEX IF NOT EXISTS github_retention ON github_deliveries(updatedAt) WHERE state IN ('applied','ignored');
      CREATE INDEX IF NOT EXISTS github_delivery_bytes ON github_deliveries(bytes);
      CREATE TABLE IF NOT EXISTS github_signals (
        seq INTEGER PRIMARY KEY REFERENCES github_deliveries(id) ON DELETE CASCADE,
        objectKey TEXT NOT NULL, settled INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS github_object_order ON github_signals(objectKey,seq) WHERE settled=0;
      CREATE TRIGGER IF NOT EXISTS github_signal_state AFTER UPDATE OF state ON github_deliveries
      BEGIN
        UPDATE github_signals SET settled=(new.state IN ('applied','ignored','dead')) WHERE seq=new.id;
      END;
      CREATE TABLE IF NOT EXISTS github_delivery_actions (
        repoId TEXT NOT NULL, operation TEXT NOT NULL,
        deliveryId INTEGER NOT NULL REFERENCES github_deliveries(id) ON DELETE CASCADE,
        actor TEXT NOT NULL, reason TEXT NOT NULL, createdAt INTEGER NOT NULL,
        replay INTEGER NOT NULL, bytes INTEGER NOT NULL,
        PRIMARY KEY(repoId,operation), UNIQUE(deliveryId,replay)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS github_action_bytes ON github_delivery_actions(bytes);
      PRAGMA user_version=${SCHEMA_VERSION};
      DELETE FROM records WHERE collection='wiki-snapshot-refs' AND id IN (SELECT id FROM records WHERE collection='tasks' AND json_extract(value,'$.state') IN ('completed','cancelled'));
    `),
      )
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  /** Prepare an indexed query on the same connection as record transactions. */
  prepare(sql: string) {
    return this.db.prepare(sql)
  }
  /** @returns An identity that changes after this connection writes or another connection commits. */
  changeToken(): string {
    return (
      String(
        this.db.prepare('SELECT total_changes() AS changes').get()?.changes,
      ) +
      ':' +
      String(this.db.prepare('PRAGMA data_version').get()?.data_version)
    )
  }
  /** Identify the managed searchable corpus without including task or evaluation bookkeeping.
   * @param repoId Owning project's exact storage namespace.
   * @returns Streaming digest of vectors and their page revisions and eligibility records.
   */
  projectCorpusToken(repoId: string): string {
    const hash = createHash('sha256')
    const statement = this.db.prepare(
      'SELECT value FROM records WHERE collection=? AND id=?',
    )
    const rows = this.db
      .prepare('SELECT id,value FROM records WHERE collection=? ORDER BY id')
      .iterate('vectors:' + repoId)
    for (const row of rows) {
      const id = String(row.id)
      hash.update(JSON.stringify([id, String(row.value)]))
      for (const collection of [
        'pages:' + repoId,
        'wiki-generations',
        'evaluation-eligibility:' + repoId,
      ])
        hash.update(
          JSON.stringify([
            collection,
            statement.get(collection, id)?.value ?? null,
          ]),
        )
      const denied = this.db
        .prepare('SELECT id,value FROM records WHERE collection=? ORDER BY id')
        .iterate(
          'evaluation-denied:' +
            repoId +
            ':' +
            createHash('sha256').update(id).digest('hex'),
        )
      for (const entry of denied)
        hash.update(JSON.stringify([String(entry.id), String(entry.value)]))
    }
    return hash.digest('hex')
  }
  /** @returns A parsed record, fetched only by its primary key. */
  get<T>(collection: string, id: string, schema: z.ZodType<T>): T | undefined {
    const row = this.db
      .prepare('SELECT value FROM records WHERE collection=? AND id=?')
      .get(collection, id)
    return row ? schema.parse(JSON.parse(String(row.value))) : undefined
  }
  put(collection: string, id: string, value: unknown): void {
    const json = JSON.stringify(value)
    const bytes = Buffer.byteLength(json)
    if (bytes > this.maxRecordBytes)
      throw new LylflowError('LIMIT', 'Record exceeds configured byte limit')
    this.db
      .prepare(
        'INSERT INTO records VALUES(?,?,?,?) ON CONFLICT(collection,id) DO UPDATE SET value=excluded.value,bytes=excluded.bytes',
      )
      .run(collection, id, json, bytes)
  }
  delete(collection: string, id: string): void {
    this.db
      .prepare('DELETE FROM records WHERE collection=? AND id=?')
      .run(collection, id)
  }
  /** @returns At most limit records whose cumulative encoded size fits the budget. */
  page(
    collection: string,
    cursor: string,
    limit: number,
    maxBytes: number,
  ): { id: string; value: unknown }[] {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      maxBytes < this.maxRecordBytes
    )
      throw new LylflowError('LIMIT', 'Invalid page budget')
    const result: { id: string; value: unknown }[] = []
    let bytes = 0
    const rows = this.db
      .prepare(
        'SELECT id, value, bytes FROM records WHERE collection=? AND id>? ORDER BY id LIMIT ?',
      )
      .iterate(collection, cursor, limit)
    for (const row of rows) {
      bytes += Number(row.bytes)
      if (bytes > maxBytes) break
      result.push({ id: String(row.id), value: JSON.parse(String(row.value)) })
    }
    return result
  }
  /** @returns Pending task keys without loading their requirement bodies. */
  pendingIds(limit: number, now = Date.now(), webhook = false): string[] {
    return this.db
      .prepare(
        `SELECT id FROM records AS task WHERE collection='tasks' AND json_extract(value,'$.state') NOT IN ('completed','blocked','cancelled')
        AND (json_extract(value,'$.nextAt')<=? OR (?=1 AND json_extract(value,'$.state')='awaiting_merge' AND json_extract(value,'$.evidence.mergePollFailures') IS NULL))
        AND (?=0 OR json_extract(value,'$.state')!='awaiting_merge' OR EXISTS
          (SELECT 1 FROM records AS signal WHERE signal.collection='merges' AND signal.id=task.id))
        AND (json_extract(value,'$.evidence.wikiSource') IS NULL OR NOT EXISTS (SELECT 1 FROM records AS paused WHERE paused.collection='wiki-paused' AND paused.id=json_extract(task.value,'$.target.repoId') AND paused.value='true')) ORDER BY id LIMIT ?`,
      )
      .all(now, Number(webhook), Number(webhook), limit)
      .map((row) => String(row.id))
  }
  task(id: string): Task | undefined {
    return this.get('tasks', id, Task)
  }
  /** Count project tasks without loading requirement bodies or depending on pagination.
   * @param repoId Configured repository identity.
   * @returns Durable task-state counts for that project only.
   */
  taskStateCounts(repoId: string): { state: State; count: number }[] {
    return this.db
      .prepare(
        "SELECT json_extract(value,'$.state') AS state,count(*) AS count FROM records WHERE collection='tasks' AND json_extract(value,'$.target.repoId')=? GROUP BY state",
      )
      .all(repoId)
      .map((row) => ({
        state: State.parse(row.state),
        count: Number(row.count),
      }))
  }
  activeWikiTasks(): number {
    return Number(
      this.db
        .prepare(
          "SELECT count(*) AS count FROM records WHERE collection='tasks' AND json_extract(value,'$.evidence.wikiSource') IS NOT NULL AND json_extract(value,'$.state') NOT IN ('completed','cancelled')",
        )
        .get()?.count,
    )
  }
  count(collection: string): number {
    return Number(
      this.db
        .prepare('SELECT count(*) AS count FROM records WHERE collection=?')
        .get(collection)?.count,
    )
  }
  save(task: Task, expectedRevision?: number, consumedMerge?: string): void {
    this.transaction(() => {
      const current = this.task(task.id)
      if (
        expectedRevision !== undefined &&
        current?.revision !== expectedRevision
      )
        throw new LylflowError('STALE', 'Task revision changed')
      this.put('tasks', task.id, Task.parse(task))
      if (consumedMerge !== undefined) {
        const hint = this.get(
          'merges',
          task.id,
          z.object({ delivery: z.string().optional() }),
        )
        if (hint && (hint.delivery ?? 'legacy') === consumedMerge)
          this.delete('merges', task.id)
      }
      if (['completed', 'cancelled'].includes(task.state))
        this.delete('wiki-snapshot-refs', task.id)
      if (['completed', 'cancelled', 'blocked'].includes(task.state))
        this.delete('merges', task.id)
      if (task.state === 'completed' && task.evidence.wikiInit)
        this.finishImport(task.target.repoId)
    })
  }
  /** @returns The function result after an atomic commit. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  activeImport(repo: string): string | undefined {
    const row = this.db
      .prepare('SELECT id FROM active_imports WHERE repo=?')
      .get(repo)
    return row ? String(row.id) : undefined
  }
  registerImport(repo: string, id: string): string {
    this.db
      .prepare('INSERT OR IGNORE INTO active_imports VALUES(?,?)')
      .run(repo, id)
    return this.activeImport(repo)!
  }
  finishImport(repo: string): void {
    this.db.prepare('DELETE FROM active_imports WHERE repo=?').run(repo)
  }
  close(): void {
    this.db.close()
  }
  /** Write a consistent SQLite snapshot before any migration copies files. */
  async backup(path: string): Promise<void> {
    mkdirSync(dirname(path), { recursive: true })
    await backup(this.db, path)
  }
}
