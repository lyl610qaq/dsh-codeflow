import { expect, test } from 'vitest'
import { ConfigSchema } from '../src/config.ts'
import { decideEvaluation, EvaluationPolicy } from '../src/evaluation/policy.ts'
import { DimensionResult, JudgeAssessment } from '../src/evaluation/types.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import example from '../config.example.json'

test('accepts a candidate exactly at each content threshold', () => {
  const f = makeEvaluationFixture()
  expect(decideEvaluation(f.facts, f.assessment, f.policy)).toEqual({
    kind: 'accepted',
    reasons: [],
    annotations: [],
  })
})

test.each([
  ['resultQuality', 89],
  ['sourceCredibility', 89],
  ['completeness', 79],
  ['consistency', 89],
] as const)('rejects %s below its independent threshold', (key, score) => {
  const f = makeEvaluationFixture()
  f.assessment.dimensions[key].score = score
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe(
    'rejected',
  )
})

test.each(['toolAccuracy', 'retrievalQuality'] as const)(
  'annotates low %s without rejecting content',
  (key) => {
    const f = makeEvaluationFixture()
    f.assessment.dimensions[key].score = 20
    const result = decideEvaluation(f.facts, f.assessment, f.policy)
    expect(result.kind).toBe('accepted_with_annotations')
    expect(result.annotations.join(' ')).toContain(key)
  },
)

test('describes difference without treating it as a quality threshold', () => {
  const f = makeEvaluationFixture()
  f.assessment.dimensions.contentDifference.score = 0
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe(
    'accepted',
  )
})

test.each([NaN, Infinity, -1, 101, null])(
  'invalid required score %s is an evaluation failure',
  (score) => {
    const f = makeEvaluationFixture()
    f.assessment.dimensions.resultQuality.score = score
    expect(() =>
      decideEvaluation(f.facts, f.assessment, f.policy),
    ).toThrowError(
      expect.objectContaining({ code: 'LYLFLOW_EVALUATION_INVALID' }),
    )
  },
)

test('keeps unsupported non-applicability inconclusive when comparison evidence exists', () => {
  const f = makeEvaluationFixture()
  f.assessment.dimensions.consistency = {
    status: 'not_applicable',
    score: null,
    reason: 'No comparisons',
    evidenceIds: [],
  }
  expect(() => decideEvaluation(f.facts, f.assessment, f.policy)).toThrowError(
    expect.objectContaining({ code: 'LYLFLOW_EVALUATION_INCONCLUSIVE' }),
  )
  f.facts.comparisonCount = 0
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe(
    'accepted',
  )
})

test.each(['resultQuality', 'sourceCredibility', 'completeness'] as const)(
  'requires a valid score for %s even with no comparisons',
  (key) => {
    const f = makeEvaluationFixture()
    f.facts.comparisonCount = 0
    f.assessment.dimensions[key] = {
      status: 'not_applicable',
      score: null,
      reason: 'Absent',
      evidenceIds: [],
    }
    expect(() =>
      decideEvaluation(f.facts, f.assessment, f.policy),
    ).toThrowError(
      expect.objectContaining({ code: 'LYLFLOW_EVALUATION_INVALID' }),
    )
  },
)

test('preserves unavailable process evidence as an annotation rather than a fabricated score', () => {
  const f = makeEvaluationFixture()
  f.assessment.dimensions.toolAccuracy = {
    status: 'unavailable',
    score: null,
    reason: 'Trace interrupted',
    evidenceIds: [],
  }
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe(
    'accepted_with_annotations',
  )
  expect(f.assessment.dimensions.toolAccuracy.score).toBeNull()
})

test('rejects an empty candidate even when all Judge scores meet thresholds', () => {
  const f = makeEvaluationFixture()
  f.facts.candidateEmpty = true
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe(
    'rejected',
  )
})

test.each(['core_contradiction', 'missing_critical_citation'] as const)(
  'rejects %s even with high dimension scores',
  (code) => {
    const f = makeEvaluationFixture()
    f.assessment.findings.push({
      code,
      message: 'Critical evidence failure',
      evidenceIds: ['raw-1'],
    })
    expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe(
      'rejected',
    )
  },
)

test('validates score availability and complete dimension fields at the JSON reader', () => {
  expect(
    DimensionResult.safeParse({
      status: 'scored',
      score: null,
      reason: 'Missing',
      evidenceIds: [],
    }).success,
  ).toBe(false)
  expect(
    DimensionResult.safeParse({
      status: 'unavailable',
      score: 100,
      reason: 'Missing',
      evidenceIds: [],
    }).success,
  ).toBe(false)
  const f = makeEvaluationFixture()
  const { resultQuality: _quality, ...dimensions } = f.assessment.dimensions
  expect(
    JudgeAssessment.safeParse({ ...f.assessment, dimensions }).success,
  ).toBe(false)
})

test('parses legacy config with the versioned policy and exact resource defaults', () => {
  const { evaluation: _evaluation, ...legacy } = example as typeof example & {
    evaluation?: object
  }
  expect(ConfigSchema.parse(legacy).evaluation).toEqual({
    version: 1,
    thresholds: {
      resultQuality: 90,
      sourceCredibility: 90,
      completeness: 80,
      consistency: 90,
    },
    warningBelow: { toolAccuracy: 80, retrievalQuality: 80 },
    timeoutMs: 120000,
    infraRetries: 2,
    inputBytes: 524288,
    reportBytes: 65536,
    traceCalls: 1000,
    traceBytes: 4194304,
    relatedPages: 4,
    referenceBytes: 1048576,
    referenceEntries: 1000,
    maxToolCalls: 16,
    maxCheckRounds: 8,
    activeEvidenceBytes: 262144,
    toolResultBytes: 65536,
    maxVerificationRuns: 2,
    verificationEnabled: false,
  })
  expect(
    ConfigSchema.parse({ ...legacy, evaluation: { infraRetries: 0 } })
      .evaluation.infraRetries,
  ).toBe(0)
})

test('checks policy limits and local reference-file configuration', () => {
  const f = makeEvaluationFixture()
  expect(
    EvaluationPolicy.safeParse({ ...f.policy, reportBytes: 0 }).success,
  ).toBe(false)
  expect(
    EvaluationPolicy.safeParse({ ...f.policy, infraRetries: -1 }).success,
  ).toBe(false)
  expect(
    EvaluationPolicy.safeParse({
      ...f.policy,
      thresholds: { ...f.policy.thresholds, resultQuality: 101 },
    }).success,
  ).toBe(false)
  expect(
    EvaluationPolicy.safeParse({
      ...f.policy,
      thresholds: { ...f.policy.thresholds, resultQuality: 0 },
    }).success,
  ).toBe(false)
  expect(() =>
    ConfigSchema.parse({
      ...example,
      evaluation: { reportBytes: example.limits.maxRecordBytes + 1 },
    }),
  ).toThrow()
  const repository = example.repositories[0]!
  expect(() =>
    ConfigSchema.parse({
      ...example,
      repositories: [
        {
          ...repository,
          retrievalReferenceFile: 'https://example.com/reference.json',
        },
      ],
    }),
  ).toThrow()
  expect(() =>
    ConfigSchema.parse({
      ...example,
      repositories: [
        { ...repository, retrievalReferenceFile: 'https:reference.json' },
      ],
    }),
  ).toThrow()
  expect(
    ConfigSchema.parse({
      ...example,
      repositories: [
        {
          ...repository,
          retrievalReferenceFile: 'C:/references/retrieval.json',
        },
      ],
    }).repositories[0]!.retrievalReferenceFile,
  ).toBe('C:/references/retrieval.json')
})
