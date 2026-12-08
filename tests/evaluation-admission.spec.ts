import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { z } from 'zod'
import { SqliteStore } from '../src/sqlite-store.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { EvaluationAdmission } from '../src/evaluation/admission.ts'
import { EvaluationReport } from '../src/evaluation/types.ts'
import {
  candidateDigest,
  evaluationFingerprint,
  stableDigest,
} from '../src/evaluation/rules.ts'
import { decideEvaluation } from '../src/evaluation/policy.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import { Wiki } from '../src/wiki/provider.ts'

function fixture() {
  const f = makeEvaluationFixture()
  f.candidate.expectedDigest = null
  f.candidate.expectedGeneration = null
  f.input.candidate = f.candidate
  const report = EvaluationReport.parse({
    schemaVersion: 1,
    reportId: 'report-1',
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
    decision: decideEvaluation(f.facts, f.assessment, f.policy),
    createdAt: new Date().toISOString(),
  })
  return { ...f, report }
}

test('authorization binds candidate content, baseline and current policy', () => {
  const f = fixture(),
    records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, f.policy)
  const admission = new EvaluationAdmission(store, () => f.policy)
  store.saveCandidate(f.candidate)
  expect(() => admission.authorize(f.candidate, f.report.reportId)).toThrow(
    /report/i,
  )
  store.saveReport(f.report)
  const token = admission.authorize(f.candidate, f.report.reportId)
  expect(() =>
    admission.authorize(
      { ...f.candidate, body: 'modified' },
      f.report.reportId,
    ),
  ).toThrow()
  expect(() =>
    admission.authorize(
      { ...f.candidate, expectedGeneration: 2 },
      f.report.reportId,
    ),
  ).toThrow()
  f.policy.thresholds.resultQuality++
  expect(() => admission.assertCurrent(token, null)).toThrow(/policy/i)
  records.close()
})

test('evaluated writes bind exact file generation; manual edits do not inherit scores', async () => {
  const root = await mkdtemp(join(tmpdir(), 'judge-admission-'))
  const f = fixture(),
    records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, f.policy),
    admission = new EvaluationAdmission(store, () => f.policy)
  const wiki = new Wiki(
    root,
    records,
    { maxBytes: 100000, pageSize: 10, exclusive: true },
    undefined,
    admission,
  )
  try {
    store.saveCandidate(f.candidate)
    store.saveReport(f.report)
    const token = admission.authorize(f.candidate, f.report.reportId)
    const result = await wiki.writeEvaluated(
      f.candidate,
      token,
      new AbortController().signal,
    )
    expect(result.kind).toBe('written')
    if (result.kind !== 'written') throw new Error('unexpected conflict')
    expect(
      admission.currentReport(
        f.candidate.repoId,
        f.candidate.pageId,
        result.digest,
        result.generation,
      )?.reportId,
    ).toBe(f.report.reportId)
    const again = await wiki.writeEvaluated(
      f.candidate,
      token,
      new AbortController().signal,
    )
    expect(again).toEqual(result)
    expect(
      records.count(
        'wiki-history:' + f.candidate.repoId + ':' + stableDigest('unused'),
      ),
    ).toBe(0)
    await wiki.write(f.candidate.pageId, 'Storage', 'Manual update')
    const page = (await wiki.read(f.candidate.pageId))!
    const generation = records.get('wiki-generations', page.id, z.number())!
    expect(
      admission.currentReport(
        f.candidate.repoId,
        page.id,
        page.digest,
        generation,
      ),
    ).toBeUndefined()
    expect(store.report(f.candidate.repoId, f.report.reportId)).toBeDefined()
  } finally {
    await wiki.close()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('evaluated writes preserve meaningful leading and trailing whitespace and reject altered low-level input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'judge-exact-body-'))
  const f = fixture(),
    records = new SqliteStore(':memory:')
  f.candidate.body = '    indented code  \n\n'
  f.report.candidateDigest = candidateDigest(f.candidate)
  const store = new EvaluationStore(records, f.policy),
    admission = new EvaluationAdmission(store, () => f.policy)
  const wiki = new Wiki(
    root,
    records,
    { maxBytes: 100000, pageSize: 10, exclusive: true },
    undefined,
    admission,
  )
  try {
    store.saveCandidate(f.candidate)
    store.saveReport(f.report)
    const token = admission.authorize(f.candidate, f.report.reportId)
    await expect(
      wiki.writeIfRevision(
        f.candidate.pageId,
        undefined,
        f.candidate.title,
        'altered body',
        'altered',
        undefined,
        false,
        new AbortController().signal,
        true,
        token,
      ),
    ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_ADMISSION' })
    await wiki.writeEvaluated(f.candidate, token, new AbortController().signal)
    expect((await wiki.read(f.candidate.pageId))?.body).toBe(f.candidate.body)
  } finally {
    await wiki.close()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
})
