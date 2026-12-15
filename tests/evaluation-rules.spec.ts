import { expect, test } from 'vitest'
import {
  candidateDigest,
  computeLineDifference,
  evaluationFingerprint,
  stableDigest,
} from '../src/evaluation/rules.ts'
import { decideEvaluation } from '../src/evaluation/policy.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'

test('normalizes CRLF while preserving code indentation and line-ending presence', () => {
  expect(computeLineDifference('a\r\nb\r\n', 'a\nb\n')).toEqual({
    added: 0,
    removed: 0,
    ratio: 0,
    identical: true,
  })
  expect(computeLineDifference('  code\n', 'code\n').identical).toBe(false)
  expect(computeLineDifference('a\n', 'a').identical).toBe(false)
})

test('uses the longest common line subsequence for repeated and reordered lines', () => {
  expect(computeLineDifference('a\nb\na', 'b\na\nb')).toEqual({
    added: 1,
    removed: 1,
    ratio: 100 / 3,
    identical: false,
  })
  expect(computeLineDifference('a\nb', 'a\nc\nb')).toEqual({
    added: 1,
    removed: 0,
    ratio: 20,
    identical: false,
  })
})

test('handles empty pages and additions without NaN', () => {
  expect(computeLineDifference('', '')).toEqual({
    added: 0,
    removed: 0,
    ratio: 0,
    identical: true,
  })
  expect(computeLineDifference(null, 'new page')).toEqual({
    added: 1,
    removed: 0,
    ratio: 100,
    identical: false,
  })
  expect(computeLineDifference(null, '')).toEqual({
    added: 0,
    removed: 0,
    ratio: 0,
    identical: true,
  })
})

test('fails explicitly when line comparison exceeds its deterministic work budget', () => {
  const previous = Array.from({ length: 4000 }, (_, i) => 'old-' + i).join('\n')
  const next = Array.from({ length: 4000 }, (_, i) => 'new-' + i).join('\n')
  expect(() => computeLineDifference(previous, next)).toThrowError(
    expect.objectContaining({ code: 'LYLFLOW_EVALUATION_INPUT_LIMIT' }),
  )
})

test('rejects corrupt core sources and leaves unavailable integrity evidence inconclusive', () => {
  const f = makeEvaluationFixture()
  f.facts.sourceIntegrity.status = 'invalid'
  expect(decideEvaluation(f.facts, f.assessment, f.policy).kind).toBe(
    'rejected',
  )
  f.facts.sourceIntegrity.status = 'unavailable'
  expect(() => decideEvaluation(f.facts, f.assessment, f.policy)).toThrowError(
    expect.objectContaining({ code: 'LYLFLOW_EVALUATION_INCONCLUSIVE' }),
  )
})

test('content digest preserves code whitespace and ignores line-ending encoding', () => {
  const f = makeEvaluationFixture()
  expect(candidateDigest({ ...f.candidate, body: 'a\r\nb' })).toBe(
    candidateDigest({ ...f.candidate, body: 'a\nb' }),
  )
  expect(candidateDigest({ ...f.candidate, body: ' code' })).not.toBe(
    candidateDigest({ ...f.candidate, body: 'code' }),
  )
  expect(candidateDigest({ ...f.candidate, title: 'Changed title' })).not.toBe(
    candidateDigest(f.candidate),
  )
  expect(candidateDigest({ ...f.candidate, sourceRefs: [] })).not.toBe(
    candidateDigest(f.candidate),
  )
})

test('canonical JSON digests ignore object-key order and retain sequence order', () => {
  expect(stableDigest({ a: 'a', b: ['b', 'c'] })).toBe(
    stableDigest({ b: ['b', 'c'], a: 'a' }),
  )
  expect(stableDigest(['a', 'b'])).not.toBe(stableDigest(['b', 'a']))
})

test('fingerprints stable fields independently of object key insertion order', () => {
  const f = makeEvaluationFixture()
  const original = evaluationFingerprint(f.input, f.policy, f.judge)
  expect(
    evaluationFingerprint(f.input, f.policy, {
      model: f.judge.model,
      provider: f.judge.provider,
    }),
  ).toBe(original)
  expect(
    evaluationFingerprint(
      {
        ...f.input,
        candidate: { ...f.candidate, body: f.candidate.body + ' changed' },
      },
      f.policy,
      f.judge,
    ),
  ).not.toBe(original)
  expect(
    evaluationFingerprint(
      f.input,
      {
        ...f.policy,
        thresholds: { ...f.policy.thresholds, resultQuality: 91 },
      },
      f.judge,
    ),
  ).not.toBe(original)
  expect(
    evaluationFingerprint(f.input, f.policy, {
      ...f.judge,
      model: 'other-model',
    }),
  ).not.toBe(original)
  expect(
    evaluationFingerprint(
      { ...f.input, rules: { body: 'other rule', digest: 'changed' } },
      f.policy,
      f.judge,
    ),
  ).not.toBe(original)
  expect(
    evaluationFingerprint(
      { ...f.input, toolTraceIds: ['other-trace'] },
      f.policy,
      f.judge,
    ),
  ).not.toBe(original)
  expect(
    evaluationFingerprint(
      { ...f.input, evidenceDigest: 'changed-evidence' },
      f.policy,
      f.judge,
    ),
  ).not.toBe(original)
})
