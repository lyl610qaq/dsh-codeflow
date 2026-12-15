import { expect, test } from 'vitest'
import {
  EvaluationAdmission,
  AdmissionToken,
} from '../src/evaluation/admission.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import {
  CandidateId,
  EvaluationReport,
  InvestigationState,
} from '../src/evaluation/types.ts'
import {
  candidateDigest,
  evaluationFingerprint,
  reportFingerprint,
  stableDigest,
} from '../src/evaluation/rules.ts'
import { decideEvaluation } from '../src/evaluation/policy.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'

function setup(
  suffix = '',
  database?: SqliteStore,
  search = false,
  taskId?: string,
) {
  const f = makeEvaluationFixture()
  f.candidate.candidateId = CandidateId.parse(f.candidate.candidateId + suffix)
  f.candidate.pageId += suffix
  f.candidate.taskId += suffix
  if (taskId) f.candidate.taskId = taskId
  f.candidate.expectedDigest = null
  f.candidate.expectedGeneration = null
  f.input.candidate = f.candidate
  f.input.runId = 'run-1' + suffix
  if (search) f.facts.coverage!.evidence[0]!.kind = 'search_wiki'
  const records = database ?? new SqliteStore(':memory:')
  const store = new EvaluationStore(records, f.policy)
  const request = evaluationFingerprint(f.input, f.policy, f.judge)
  const investigation = InvestigationState.parse({
    runId: f.input.runId,
    requestFingerprint: request,
    policyDigest: stableDigest(f.policy),
    status: 'sufficient',
    checks: f.assessment.checks,
    evidenceIds: ['raw-1'],
    usage: {
      calls: 1,
      rounds: 1,
      evidenceBytes: 50,
      verificationRuns: 0,
      elapsedMs: 5,
      inputTokens: null,
      outputTokens: null,
    },
    stopReason: 'evidence_sufficient',
    investigationDigest: 'investigation-1',
  })
  const report = EvaluationReport.parse({
    schemaVersion: 2,
    reportId: 'report-1' + suffix,
    candidateId: f.candidate.candidateId,
    repoId: f.candidate.repoId,
    taskId: f.candidate.taskId,
    pageId: f.candidate.pageId,
    attemptId: f.input.attemptId,
    inputDigest: stableDigest(f.input),
    policyDigest: stableDigest(f.policy),
    fingerprint: request,
    requestFingerprint: request,
    reportFingerprint: reportFingerprint(
      request,
      investigation.investigationDigest!,
    ),
    investigationDigest: investigation.investigationDigest,
    runId: investigation.runId,
    usage: investigation.usage,
    stopReason: 'evidence_sufficient',
    candidateDigest: candidateDigest(f.candidate),
    judge: f.judge,
    ruleFacts: f.facts,
    assessment: f.assessment,
    decision: decideEvaluation(f.facts, f.assessment, f.policy),
    createdAt: new Date().toISOString(),
  })
  store.saveCandidate(f.candidate)
  store.saveInput(report.reportId, f.input)
  store.saveInvestigation(f.candidate.repoId, investigation)
  store.saveReport(report)
  return { ...f, records, store, report, investigation }
}

test('new authorization requires an active report and fresh evidence validation', async () => {
  const f = setup()
  try {
    const withoutTools = new EvaluationAdmission(f.store, () => f.policy)
    await expect(
      Promise.resolve().then(() =>
        withoutTools.authorize(f.candidate, f.report.reportId),
      ),
    ).rejects.toThrow(/evidence/i)
    let fresh = false
    const admission = new EvaluationAdmission(
      f.store,
      () => f.policy,
      () => ({
        async validateInvestigationEvidence() {
          return {
            valid: fresh,
            reason: 'Related Wiki changed',
            evidenceVersions: [],
          }
        },
      }),
    )
    await expect(
      admission.authorize(f.candidate, f.report.reportId),
    ).rejects.toThrow(/changed/i)
    fresh = true
    const token = await admission.authorize(f.candidate, f.report.reportId)
    expect(token.investigationDigest).toBe('investigation-1')
    f.records.put(
      'evaluation-investigations:' + f.candidate.repoId,
      'unused',
      {},
    )
    expect(() => admission.assertCurrent(token, null)).not.toThrow()
    const legacy = EvaluationReport.parse({
      ...f.report,
      schemaVersion: 1,
      reportId: 'legacy',
    })
    f.store.saveReport(legacy)
    await expect(
      admission.authorize(f.candidate, legacy.reportId),
    ).rejects.toThrow(/active/i)
  } finally {
    f.records.close()
  }
})

test('a begun publication batch preserves exact tokens through policy and corpus changes', async () => {
  const first = setup('', undefined, true)
  try {
    const admission = new EvaluationAdmission(
      first.store,
      () => first.policy,
      () => ({
        async validateInvestigationEvidence() {
          return { valid: true, evidenceVersions: [] }
        },
      }),
    )
    const firstToken = await admission.authorize(
      first.candidate,
      first.report.reportId,
    )
    const second = setup('-2', first.records, true, first.candidate.taskId)
    const secondToken = await admission.authorize(
      second.candidate,
      second.report.reportId,
    )
    const members = [
      { candidate: first.candidate, token: firstToken, current: null },
      { candidate: second.candidate, token: secondToken, current: null },
    ]
    const tokens = admission.beginBatch(
      first.candidate.repoId,
      'snapshot-1',
      members,
    )
    first.policy.thresholds.resultQuality++
    first.records.put('vectors:' + first.candidate.repoId, 'new-indexed', {
      vector: [1],
    })
    for (const token of tokens)
      expect(() => admission.assertCurrent(token, null)).not.toThrow()
    expect(
      admission.beginBatch(first.candidate.repoId, 'snapshot-1', members),
    ).toEqual(tokens)
    expect(() =>
      admission.assertCurrent(
        {
          ...tokens[0]!,
          evidenceVersions: [
            { locator: first.candidate.pageId, version: 'tampered' },
          ],
        },
        null,
      ),
    ).toThrow(/batch/i)
    expect(() => admission.beginBatch('999', 'snapshot-1', members)).toThrow(
      /project/i,
    )
    admission.bind(tokens[0]!, { digest: 'published', generation: 1 })
    expect(() =>
      admission.beginBatch(first.candidate.repoId, 'snapshot-1', members),
    ).toThrow(/revision/i)
  } finally {
    first.records.close()
  }
})

test('preflight authorizations survive later candidate and report bookkeeping for another page', async () => {
  const first = setup()
  try {
    const admission = new EvaluationAdmission(
      first.store,
      () => first.policy,
      () => ({
        async validateInvestigationEvidence() {
          return { valid: true, evidenceVersions: [] }
        },
      }),
    )
    const firstToken = await admission.authorize(
      first.candidate,
      first.report.reportId,
    )
    const second = setup('-2', first.records)
    const secondToken = await admission.authorize(
      second.candidate,
      second.report.reportId,
    )
    expect(() => admission.assertCurrent(firstToken, null)).not.toThrow()
    expect(() => admission.assertCurrent(secondToken, null)).not.toThrow()
  } finally {
    first.records.close()
  }
})

test('a managed searchable corpus change invalidates a search-backed authorization', async () => {
  const f = setup('', undefined, true)
  try {
    const admission = new EvaluationAdmission(
      f.store,
      () => f.policy,
      () => ({
        async validateInvestigationEvidence() {
          return { valid: true, evidenceVersions: [] }
        },
      }),
    )
    const token = await admission.authorize(f.candidate, f.report.reportId)
    f.records.put('vectors:999', 'foreign', { vector: [1] })
    expect(() => admission.assertCurrent(token, null)).not.toThrow()
    f.records.put('vectors:' + f.candidate.repoId, 'newly-indexed', {
      vector: [1],
    })
    expect(() => admission.assertCurrent(token, null)).toThrow(/corpus/i)
  } finally {
    f.records.close()
  }
})

test('a managed corpus change during evidence validation cannot become the authorization baseline', async () => {
  const f = setup('', undefined, true)
  try {
    const admission = new EvaluationAdmission(
      f.store,
      () => f.policy,
      () => ({
        async validateInvestigationEvidence() {
          // A search receipt was checked before another evidence read yielded to a Wiki writer.
          await Promise.resolve()
          f.records.put('vectors:' + f.candidate.repoId, 'newly-indexed', {
            vector: [1],
          })
          return { valid: true, evidenceVersions: [] }
        },
      }),
    )
    await expect(
      admission.authorize(f.candidate, f.report.reportId),
    ).rejects.toThrow(/corpus/i)
  } finally {
    f.records.close()
  }
})

test('changed managed related evidence invalidates authorization inside the commit lock', async () => {
  const f = setup()
  try {
    const related = 'projects/repo-' + f.candidate.repoId + '/concepts/related'
    f.records.put('pages:' + f.candidate.repoId, related, {
      digest: 'before',
      generation: 1,
    })
    f.records.put('wiki-generations', related, 1)
    const admission = new EvaluationAdmission(
      f.store,
      () => f.policy,
      () => ({
        async validateInvestigationEvidence() {
          return {
            valid: true,
            evidenceVersions: [{ locator: related, version: 'before:1' }],
          }
        },
      }),
    )
    const token = await admission.authorize(f.candidate, f.report.reportId)
    expect(() => admission.assertCurrent(token, null)).not.toThrow()
    f.records.put('pages:' + f.candidate.repoId, related, {
      digest: 'after',
      generation: 2,
    })
    f.records.put('wiki-generations', related, 2)
    expect(() => admission.assertCurrent(token, null)).toThrow(/evidence/i)
  } finally {
    f.records.close()
  }
})

test('legacy persisted intents retain report recovery without obtaining new authorization', () => {
  const f = setup()
  try {
    const legacy = EvaluationReport.parse({
      ...f.report,
      schemaVersion: 1,
      reportId: 'legacy',
    })
    f.store.saveReport(legacy)
    const token = AdmissionToken.parse({
      repoId: f.candidate.repoId,
      taskId: f.candidate.taskId,
      pageId: f.candidate.pageId,
      candidateId: f.candidate.candidateId,
      candidateDigest: legacy.candidateDigest,
      reportId: legacy.reportId,
      policyDigest: legacy.policyDigest,
      expectedDigest: null,
      expectedGeneration: null,
    })
    expect(
      new EvaluationAdmission(f.store, () => f.policy).assertReport(token)
        .schemaVersion,
    ).toBe(1)
  } finally {
    f.records.close()
  }
})
