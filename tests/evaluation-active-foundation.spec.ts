import { expect, test } from 'vitest'
import { EvaluationPolicy, decideEvaluation } from '../src/evaluation/policy.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import {
  evaluationFingerprint,
  reportFingerprint,
} from '../src/evaluation/rules.ts'
import { ActiveEvaluationReport } from '../src/evaluation/types.ts'

test('resolves bounded active investigation defaults', () => {
  expect(EvaluationPolicy.parse({})).toMatchObject({
    maxToolCalls: 16,
    maxCheckRounds: 8,
    activeEvidenceBytes: 262144,
    toolResultBytes: 65536,
    maxVerificationRuns: 2,
    verificationEnabled: false,
  })
})

test('a verified low content score refutes before unavailable remaining dimensions', () => {
  const f = makeEvaluationFixture()
  f.assessment.dimensions.resultQuality.score = 20
  f.assessment.dimensions.completeness = {
    status: 'unavailable',
    score: null,
    reason: 'Stopped after refutation',
    evidenceIds: [],
  }
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe(
    'rejected',
  )
})

test('missing content evidence is inconclusive without a quality decision', () => {
  const f = makeEvaluationFixture()
  f.assessment.dimensions.resultQuality = {
    status: 'unavailable',
    score: null,
    reason: 'Cannot read source',
    evidenceIds: [],
  }
  expect(() => decideEvaluation(f.facts, f.assessment, f.policy)).toThrowError(
    expect.objectContaining({ code: 'LYLFLOW_EVALUATION_INCONCLUSIVE' }),
  )
})

test('keeps investigation checks, immutable observations and cumulative retry budgets scoped', () => {
  const records = new SqliteStore(':memory:', 1024)
  try {
    const store = new EvaluationStore(records, EvaluationPolicy.parse({}))
    const usage = {
      calls: 1,
      rounds: 1,
      evidenceBytes: 4,
      verificationRuns: 0,
      elapsedMs: 2,
      inputTokens: null,
      outputTokens: null,
    }
    const state = {
      runId: 'run-1',
      requestFingerprint: 'request-1',
      policyDigest: 'policy-1',
      status: 'checking' as const,
      checks: [],
      evidenceIds: [],
      usage,
    }
    store.saveInvestigation('1', state)
    const request = {
      checkId: 'check-1',
      claimId: 'claim-1',
      reason: 'Read source',
      kind: 'read_source' as const,
      handle: 'host-source',
    }
    store.saveCheck('1', {
      runId: state.runId,
      request,
      round: 1,
      state: 'started',
    })
    const observation = {
      evidenceId: 'ev-1',
      checkId: request.checkId,
      repoId: '1',
      locator: 'raw/source',
      digest: 'digest',
      kind: request.kind,
      version: 'v1',
      observedAt: new Date().toISOString(),
      status: 'available' as const,
      excerpt: 'text',
      complete: true,
    }
    store.appendObservation('1', state.runId, observation)
    store.appendObservation('1', state.runId, observation)
    expect(store.observations('1', state.runId, '', 1).items).toEqual([
      observation,
    ])
    expect(store.observations('2', state.runId, '', 1).items).toEqual([])
    expect(() =>
      store.appendObservation('2', state.runId, observation),
    ).toThrow()
    expect(() =>
      store.appendObservation('1', state.runId, {
        ...observation,
        excerpt: 'changed',
      }),
    ).toThrow()
    expect(store.checks('1', state.runId, '', 1).items[0]?.state).toBe(
      'started',
    )
    store.saveCheck('1', {
      runId: state.runId,
      request,
      round: 1,
      state: 'unknown',
    })
    expect(() =>
      store.saveCheck('1', {
        runId: state.runId,
        request,
        round: 1,
        state: 'started',
      }),
    ).toThrow()
    store.saveBudget('1', 'candidate-1', 'policy-1', usage)
    expect(store.budget('1', 'candidate-1', 'policy-1')).toEqual(usage)
    expect(() =>
      store.saveBudget('1', 'candidate-1', 'policy-1', { ...usage, calls: 0 }),
    ).toThrow()
    expect(store.investigation('2', state.runId)).toBeUndefined()
  } finally {
    records.close()
  }
})

test('database change identity observes same-connection writes', () => {
  const records = new SqliteStore(':memory:')
  try {
    const before = records.changeToken()
    records.put('wiki', 'page', { body: 'new' })
    const afterWrite = records.changeToken()
    expect(afterWrite).not.toBe(before)
    records.delete('wiki', 'page')
    expect(records.changeToken()).not.toBe(afterWrite)
  } finally {
    records.close()
  }
})

test('active admission requires resolved Host checks and complete available evidence', () => {
  const f = makeEvaluationFixture()
  const claim = {
    claimId: 'core',
    text: 'Writes persist before acknowledgement',
    dimensions: ['resultQuality' as const],
    required: true,
    status: 'supported' as const,
    supportingIds: ['raw-1'],
    refutingIds: [],
    reason: 'Source read',
  }
  const observation = {
    evidenceId: 'raw-1',
    checkId: 'read-1',
    repoId: f.candidate.repoId,
    locator: 'raw/source',
    digest: 'hash',
    kind: 'read_source' as const,
    version: 'v1',
    observedAt: new Date().toISOString(),
    status: 'available' as const,
    excerpt: f.candidate.body,
    complete: true,
  }
  f.facts.coverage = {
    requiredChecks: [claim],
    evidence: [observation],
    comparisonComplete: true,
    initialEvidenceIds: [],
  }
  f.assessment.checks = [claim]
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe(
    'accepted',
  )
  f.facts.coverage.initialEvidenceIds.push('candidate-1')
  f.assessment.dimensions.contentDifference.evidenceIds = ['candidate-1']
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe(
    'accepted',
  )
  f.assessment.checks = []
  expect(() => decideEvaluation(f.facts, f.assessment, f.policy)).toThrowError(
    expect.objectContaining({ code: 'LYLFLOW_EVALUATION_INCONCLUSIVE' }),
  )
  f.assessment.checks = [claim]
  observation.complete = false
  expect(() => decideEvaluation(f.facts, f.assessment, f.policy)).toThrowError(
    expect.objectContaining({ code: 'LYLFLOW_EVALUATION_INVALID' }),
  )
})

test('request and final fingerprints preserve model effort and investigation identity', () => {
  const f = makeEvaluationFixture()
  const request = evaluationFingerprint(f.input, f.policy, f.judge)
  expect(
    evaluationFingerprint(f.input, f.policy, {
      ...f.judge,
      reasoningEffort: 'high',
    }),
  ).not.toBe(request)
  expect(reportFingerprint(request, 'first')).not.toBe(
    reportFingerprint(request, 'second'),
  )
})

test('active reports require Host coverage rather than upgrading legacy evidence implicitly', () => {
  const f = makeEvaluationFixture()
  const { coverage: _coverage, ...legacyFacts } = f.facts
  expect(
    ActiveEvaluationReport.shape.ruleFacts.safeParse(legacyFacts).success,
  ).toBe(false)
})
