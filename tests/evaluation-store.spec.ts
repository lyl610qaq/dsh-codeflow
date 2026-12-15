import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { EvaluationPolicy } from '../src/evaluation/policy.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import { EvaluationReport, CandidateId } from '../src/evaluation/types.ts'
import {
  candidateDigest,
  evaluationFingerprint,
  stableDigest,
} from '../src/evaluation/rules.ts'

test('chunked evidence survives reopening and detects missing or corrupt chunks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'judge-store-'))
  const path = join(root, 'state.sqlite')
  try {
    let records = new SqliteStore(path, 1024)
    let store = new EvaluationStore(records, EvaluationPolicy.parse({}))
    const value = { body: '证据'.repeat(2000) }
    store.writeChunked('evaluation-inputs:1', 'one', value)
    expect(records.count('evaluation-chunks:1')).toBeGreaterThan(1)
    records.close()
    records = new SqliteStore(path, 1024)
    store = new EvaluationStore(records, EvaluationPolicy.parse({}))
    expect(
      store.readChunked(
        'evaluation-inputs:1',
        'one',
        z.object({ body: z.string() }),
      ),
    ).toEqual(value)
    expect(
      store.readChunked('evaluation-inputs:2', 'one', z.unknown()),
    ).toBeUndefined()
    const chunk = records.page('evaluation-chunks:1', '', 1, 1024)[0]!
    records.delete('evaluation-chunks:1', chunk.id)
    expect(() =>
      store.readChunked('evaluation-inputs:1', 'one', z.unknown()),
    ).toThrow(/evidence/i)
    records.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('v3 upgrade keeps original records and a verified immutable backup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'judge-v4-'))
  const path = join(root, 'state.sqlite')
  try {
    let records = new SqliteStore(path)
    records.put('raw', 'retained', { body: 'immutable' })
    records.close()
    let db = new DatabaseSync(path)
    db.exec('PRAGMA user_version=3')
    db.close()
    records = new SqliteStore(path)
    expect(
      records.get('raw', 'retained', z.object({ body: z.string() })),
    ).toEqual({ body: 'immutable' })
    records.close()
    db = new DatabaseSync(path)
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    db.close()
    expect(version).toBe(5)
    db = new DatabaseSync(path + '.v3-backup.sqlite', { readOnly: true })
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(3)
    expect(db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok')
    db.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an invalid existing backup stops migration without changing the original database', async () => {
  const root = await mkdtemp(join(tmpdir(), 'judge-invalid-backup-')),
    path = join(root, 'data.sqlite')
  try {
    const store = new SqliteStore(path)
    store.put('raw', 'source', { body: 'retained' })
    store.close()
    let db = new DatabaseSync(path)
    db.exec('PRAGMA user_version=3')
    db.close()
    db = new DatabaseSync(path + '.v3-backup.sqlite')
    db.exec('PRAGMA user_version=99')
    db.close()
    expect(() => new SqliteStore(path)).toThrow('backup is invalid')
    db = new DatabaseSync(path)
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(3)
    expect(
      String(
        db
          .prepare('SELECT value FROM records WHERE collection=? AND id=?')
          .get('raw', 'source')?.value,
      ),
    ).toContain('retained')
    db.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('rejection atomically removes only its task candidate and input, preserving report and raw', () => {
  const records = new SqliteStore(':memory:'),
    f = makeEvaluationFixture(),
    store = new EvaluationStore(records, f.policy)
  const report = EvaluationReport.parse({
    schemaVersion: 1,
    reportId: 'rejected-report',
    candidateId: f.candidate.candidateId,
    repoId: f.candidate.repoId,
    taskId: f.candidate.taskId,
    pageId: f.candidate.pageId,
    attemptId: f.input.attemptId,
    inputDigest: stableDigest(f.input),
    policyDigest: stableDigest(f.policy),
    fingerprint: evaluationFingerprint(f.input, f.policy, f.judge),
    candidateDigest: candidateDigest(f.candidate),
    judge: f.judge,
    ruleFacts: f.facts,
    assessment: f.assessment,
    decision: {
      kind: 'rejected',
      reasons: ['resultQuality below 90'],
      annotations: [],
    },
    createdAt: new Date().toISOString(),
  })
  store.saveCandidate(f.candidate)
  store.saveInput(report.reportId, f.input)
  store.writeChunked(
    'evaluation-frozen-inputs:' + f.candidate.repoId,
    f.candidate.candidateId,
    f.input,
  )
  store.writeChunked(
    'evaluation-resolution-inputs:' + f.candidate.repoId,
    f.candidate.candidateId,
    f.input,
  )
  const other = {
    ...f.candidate,
    candidateId: CandidateId.parse('other-candidate'),
    taskId: 'other-task',
  }
  store.saveCandidate(other)
  const priorInputs = Array.from(
    { length: 40 },
    (_, index) => 'prior-run-' + index,
  )
  for (const id of priorInputs) store.saveInput(id, f.input)
  store.writeChunked(
    'evaluation-inputs:' + f.candidate.repoId,
    'legacy-unindexed-run',
    f.input,
  )
  store.saveInput('other-run', { ...f.input, candidate: other })
  const foreignInput = {
    ...f.input,
    candidate: { ...f.candidate, repoId: '999' },
  }
  store.saveInput('foreign-run', foreignInput)
  const artifact = {
    body: f.input.sources[0]!.body,
    originLocator: 'feedback:original',
  }
  store.writeChunked(
    'evaluation-source-artifacts:' + f.candidate.repoId,
    f.candidate.sourceRefs[0]!.digest,
    artifact,
  )
  records.put('raw', 'source', { body: 'immutable' })
  store.rejectCandidate(report)
  expect(
    store.candidate(f.candidate.repoId, f.candidate.candidateId),
  ).toBeUndefined()
  expect(store.input(f.candidate.repoId, report.reportId)).toBeUndefined()
  for (const id of priorInputs)
    expect(store.input(f.candidate.repoId, id)).toBeUndefined()
  expect(
    store.input(f.candidate.repoId, 'legacy-unindexed-run'),
  ).toBeUndefined()
  expect(store.input(other.repoId, 'other-run')?.candidate).toEqual(other)
  expect(store.input('999', 'foreign-run')).toEqual(foreignInput)
  expect(
    store.readChunked(
      'evaluation-source-artifacts:' + f.candidate.repoId,
      f.candidate.sourceRefs[0]!.digest,
      z.object({ body: z.string(), originLocator: z.string() }),
    ),
  ).toEqual(artifact)
  expect(
    store.readChunked(
      'evaluation-frozen-inputs:' + f.candidate.repoId,
      f.candidate.candidateId,
      z.unknown(),
    ),
  ).toBeUndefined()
  expect(
    store.readChunked(
      'evaluation-resolution-inputs:' + f.candidate.repoId,
      f.candidate.candidateId,
      z.unknown(),
    ),
  ).toBeUndefined()
  expect(store.report(f.candidate.repoId, report.reportId)).toEqual(report)
  expect(store.candidate(other.repoId, other.candidateId)).toEqual(other)
  expect(records.get('raw', 'source', z.object({ body: z.string() }))).toEqual({
    body: 'immutable',
  })
  records.close()
})
