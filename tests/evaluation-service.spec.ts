import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import {
  EvaluationService,
  computeRuleFacts,
} from '../src/evaluation/service.ts'
import { evaluationFingerprint, stableDigest } from '../src/evaluation/rules.ts'
import type { JudgeRuntime } from '../src/evaluation/judge.ts'
import type { CheckRequest } from '../src/evaluation/types.ts'
import { digest } from '../src/ids.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import {
  createActiveJudge,
  assessWithEvidence,
  createActiveEvidenceTools,
} from './helpers/active-evaluation.ts'
test('a source footer alone is an empty candidate rather than substantive knowledge', () => {
  const fixture = makeEvaluationFixture()
  fixture.input.candidate.body =
    '\n\nSource ' + fixture.candidate.sourceRefs[0]!.locator + '\n'
  expect(
    computeRuleFacts(fixture.input, fixture.assessment).candidateEmpty,
  ).toBe(true)
})

test('the shared fixture includes the captured evidence needed to reproduce its process facts', () => {
  const f = makeEvaluationFixture()
  const facts = computeRuleFacts(f.input, f.assessment)
  expect(facts.toolAccuracy).toEqual(f.facts.toolAccuracy)
  expect(facts.retrieval).toEqual(f.facts.retrieval)
})

test('persists a report once for one immutable input and actual model', async () => {
  const f = makeEvaluationFixture()
  const records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, f.policy)
  let calls = 0
  const service = new EvaluationService(
    store,
    f.policy,
    {
      identity: f.judge,
      async assess(input, runtime, signal) {
        calls++
        expect(store.input(f.candidate.repoId, runtime.runId)).toEqual({
          ...input,
          runId: undefined,
        })
        return assessWithEvidence(input, runtime, signal, f.assessment)
      },
    },
    createActiveEvidenceTools,
  )
  try {
    const report = await service.evaluate(f.input, new AbortController().signal)
    expect(report.decision.kind).toBe('accepted')
    expect(report.ruleFacts.toolAccuracy.score).toBe(100)
    expect(
      await service.evaluate(f.input, new AbortController().signal),
    ).toEqual(report)
    expect(calls).toBe(1)
    const changed = {
      ...f.input,
      rules: { body: 'Other requirement', digest: digest('Other requirement') },
    }
    expect(
      (await service.evaluate(changed, new AbortController().signal)).reportId,
    ).not.toBe(report.reportId)
    expect(calls).toBe(2)
  } finally {
    records.close()
  }
})

test('uses host source integrity and removes rejected candidate copies without changing raw sources', async () => {
  const f = makeEvaluationFixture()
  const records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, f.policy)
  store.saveCandidate(f.candidate)
  const service = new EvaluationService(
    store,
    f.policy,
    createActiveJudge(f.judge, f.assessment),
    createActiveEvidenceTools,
  )
  try {
    const report = await service.evaluate(
      {
        ...f.input,
        sources: [{ ...f.input.sources[0]!, body: 'Corrupted source' }],
      },
      new AbortController().signal,
    )
    expect(report.decision.kind).toBe('rejected')
    expect(report.ruleFacts.sourceIntegrity.status).toBe('invalid')
    expect(
      store.candidate(f.candidate.repoId, f.candidate.candidateId),
    ).toBeUndefined()
    expect(store.input(f.candidate.repoId, report.reportId)).toBeUndefined()
    expect(f.input.sources[0]!.body).toBe(f.candidate.body)
    expect(store.report(f.candidate.repoId, report.reportId)).toEqual(report)
  } finally {
    records.close()
  }
})

test('quality rejection clears prior failed run inputs while retaining their evidence audit', async () => {
  const f = makeEvaluationFixture()
  f.assessment.dimensions.resultQuality = {
    ...f.assessment.dimensions.resultQuality,
    status: 'scored',
    score: 89,
  }
  const records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, f.policy)
  const runIds: string[] = []
  const service = new EvaluationService(
    store,
    f.policy,
    {
      identity: f.judge,
      async assess(input, runtime, signal) {
        runIds.push(runtime.runId)
        const assessment = await assessWithEvidence(
          input,
          runtime,
          signal,
          f.assessment,
        )
        if (runIds.length === 1)
          throw new Error('Provider disconnected after evidence reads')
        return assessment
      },
    },
    createActiveEvidenceTools,
  )
  try {
    store.saveCandidate(f.candidate)
    await expect(
      service.evaluate(f.input, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_INFRA' })
    expect(store.input(f.candidate.repoId, runIds[0]!)?.candidate.body).toBe(
      f.candidate.body,
    )
    const report = await service.evaluate(f.input, new AbortController().signal)
    expect(report.decision.kind).toBe('rejected')
    expect(runIds).toHaveLength(2)
    for (const runId of runIds) {
      expect(store.input(f.candidate.repoId, runId)).toBeUndefined()
      expect(
        store.investigation(f.candidate.repoId, runId)?.checks.length,
      ).toBeGreaterThan(0)
      expect(
        store.observations(f.candidate.repoId, runId, '', 10).items.length,
      ).toBeGreaterThan(0)
      expect(
        store.checks(f.candidate.repoId, runId, '', 10).items.length,
      ).toBeGreaterThan(0)
    }
    expect(store.report(f.candidate.repoId, report.reportId)).toEqual(report)
  } finally {
    records.close()
  }
})

test('derives accuracy from judgments for captured stable call identities without treating tool success as correctness', () => {
  const f = makeEvaluationFixture()
  f.input.evidenceRecords = [
    {
      id: 'observed-1',
      kind: 'tool',
      body: JSON.stringify({
        id: 'observed-1',
        scope: {
          repoId: f.candidate.repoId,
          taskId: f.candidate.taskId,
          attemptId: 'attempt-1',
          sessionId: 'child-1',
          phase: 'implementing',
        },
        callId: 'provider-call',
        sequence: 1,
        tool: 'read',
        status: 'error',
        truncated: false,
      }),
    },
  ]
  f.input.toolTraceIds = ['observed-1']
  f.assessment.toolCalls = [
    {
      callId: 'observed-1',
      judgment: 'correct',
      reason: 'Reasonable failure probe',
      evidenceIds: ['observed-1'],
    },
    {
      callId: 'unknown-call',
      judgment: 'incorrect',
      reason: 'Not observed',
      evidenceIds: [],
    },
  ]
  const facts = computeRuleFacts(f.input, f.assessment)
  expect(facts.toolAccuracy).toEqual({
    correct: 1,
    incorrect: 0,
    unassessable: 0,
    total: 1,
    score: 100,
    coverage: 1,
  })
  f.assessment.toolCalls = []
  expect(computeRuleFacts(f.input, f.assessment).toolAccuracy).toEqual({
    correct: 0,
    incorrect: 0,
    unassessable: 1,
    total: 1,
    score: null,
    coverage: 0,
  })
  f.input.toolTraceIds.push('missing-capture')
  expect(computeRuleFacts(f.input, f.assessment).toolAccuracy.total).toBe(2)
  expect(
    computeRuleFacts(f.input, f.assessment).toolAccuracy.unassessable,
  ).toBe(2)
})

test('does not fabricate precision and recall without captured complete references', () => {
  const f = makeEvaluationFixture()
  f.input.evidenceRecords = f.input.evidenceRecords.filter(
    (record) => record.kind !== 'retrieval',
  )
  expect(computeRuleFacts(f.input, f.assessment).retrieval).toEqual({
    precision: null,
    recall: null,
  })
})

test('keeps missing retrieval evidence unavailable and reports only Host-computed line difference', async () => {
  const f = makeEvaluationFixture()
  f.input.evidenceRecords = f.input.evidenceRecords.filter(
    (record) => record.kind !== 'retrieval',
  )
  f.assessment.dimensions.contentDifference.score = 100
  const records = new SqliteStore(':memory:')
  const service = new EvaluationService(
    new EvaluationStore(records, f.policy),
    f.policy,
    createActiveJudge(f.judge, f.assessment),
    createActiveEvidenceTools,
  )
  try {
    const report = await service.evaluate(f.input, new AbortController().signal)
    expect(report.assessment.dimensions.retrievalQuality.status).toBe(
      'unavailable',
    )
    expect(report.assessment.dimensions.retrievalQuality.score).toBeNull()
    expect(report.assessment.dimensions.contentDifference.score).toBe(
      f.facts.difference.ratio,
    )
    expect(report.decision.kind).toBe('accepted_with_annotations')
  } finally {
    records.close()
  }
})

test('classifies provider failures as infrastructure failures without persisting rejected reports', async () => {
  const f = makeEvaluationFixture()
  const records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, f.policy)
  const service = new EvaluationService(
    store,
    f.policy,
    {
      identity: f.judge,
      async assess() {
        throw new Error('Provider unavailable')
      },
    },
    createActiveEvidenceTools,
  )
  try {
    await expect(
      service.evaluate(f.input, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_INFRA' })
    expect(
      store.report(
        f.candidate.repoId,
        evaluationFingerprint(f.input, f.policy, f.judge),
      ),
    ).toBeUndefined()
  } finally {
    records.close()
  }
})

test.each(['citation', 'snapshot'])(
  'rejects candidates containing only generated %s metadata even when Judge scores are high',
  async (kind) => {
    const f = makeEvaluationFixture()
    if (kind === 'citation')
      f.candidate.body = '\n\nSource ' + f.candidate.sourceRefs[0]!.locator
    else {
      const commit = 'b'.repeat(40)
      const ref = {
        ...f.candidate.sourceRefs[0]!,
        kind: 'commit' as const,
        locator: commit + ':src/store.ts',
      }
      f.candidate.sourceRefs = [ref]
      f.input.sources[0]!.ref = ref
      f.input.evidenceHandles[0]!.locator = ref.locator
      f.candidate.body =
        'Snapshot ' + 'a'.repeat(64) + '; source ' + commit + '.'
    }
    f.input.candidate = f.candidate
    const records = new SqliteStore(':memory:')
    const service = new EvaluationService(
      new EvaluationStore(records, f.policy),
      f.policy,
      createActiveJudge(f.judge, f.assessment),
      createActiveEvidenceTools,
    )
    try {
      const report = await service.evaluate(
        f.input,
        new AbortController().signal,
      )
      expect(report.ruleFacts.candidateEmpty).toBe(true)
      expect(report.decision.kind).toBe('rejected')
      expect(report.decision.reasons).toContain('Candidate content is empty')
    } finally {
      records.close()
    }
  },
)

test('bounds core input before invoking Judge and never turns an invalid report into rejection', async () => {
  const f = makeEvaluationFixture()
  const records = new SqliteStore(':memory:')
  const policy = { ...f.policy, inputBytes: 100 }
  let calls = 0
  const service = new EvaluationService(
    new EvaluationStore(records, policy),
    policy,
    {
      identity: f.judge,
      async assess() {
        calls++
        return f.assessment
      },
    },
    createActiveEvidenceTools,
  )
  try {
    await expect(
      service.evaluate(f.input, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_INPUT_LIMIT' })
    expect(calls).toBe(0)
  } finally {
    records.close()
  }
})

test('aborts the owned Judge on timeout without automatically retrying or saving a quality rejection', async () => {
  const f = makeEvaluationFixture()
  const records = new SqliteStore(':memory:')
  const policy = { ...f.policy, timeoutMs: 20 }
  const store = new EvaluationStore(records, policy)
  let calls = 0
  let cleaned = false
  const service = new EvaluationService(
    store,
    policy,
    {
      identity: f.judge,
      assess(_input, _runtime, signal) {
        calls++
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              cleaned = true
              reject(signal.reason)
            },
            { once: true },
          )
        })
      },
    },
    createActiveEvidenceTools,
  )
  try {
    await expect(
      service.evaluate(f.input, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_TIMEOUT' })
    expect(cleaned).toBe(true)
    expect(calls).toBe(1)
    expect(
      store.report(
        f.candidate.repoId,
        evaluationFingerprint(f.input, policy, f.judge),
      ),
    ).toBeUndefined()
  } finally {
    records.close()
  }
})

test('checks model evidence references again before saving a finalized report', async () => {
  const f = makeEvaluationFixture()
  f.assessment.dimensions.resultQuality.evidenceIds = ['forged-evidence']
  const records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, f.policy)
  const service = new EvaluationService(
    store,
    f.policy,
    createActiveJudge(f.judge, f.assessment),
    createActiveEvidenceTools,
  )
  try {
    await expect(
      service.evaluate(f.input, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_INVALID' })
    expect(
      store.report(
        f.candidate.repoId,
        evaluationFingerprint(f.input, f.policy, f.judge),
      ),
    ).toBeUndefined()
  } finally {
    records.close()
  }
})

test('a zero-check high-score answer remains inconclusive and retains the candidate', async () => {
  const f = makeEvaluationFixture(),
    records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, f.policy)
  store.saveCandidate(f.candidate)
  const service = new EvaluationService(
    store,
    f.policy,
    {
      identity: f.judge,
      async assess() {
        return f.assessment
      },
    },
    createActiveEvidenceTools,
  )
  try {
    await expect(
      service.evaluate(f.input, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_INCONCLUSIVE' })
    expect(
      store.candidate(f.candidate.repoId, f.candidate.candidateId),
    ).toEqual(f.candidate)
    expect(
      records.page(
        'evaluation-reports:' + f.candidate.repoId,
        '',
        10,
        records.maxRecordBytes,
      ),
    ).toHaveLength(0)
    expect(
      store.budget(
        f.candidate.repoId,
        f.candidate.candidateId,
        stableDigest(f.policy),
      ),
    ).toMatchObject({ calls: 0 })
  } finally {
    records.close()
  }
})

test('a required content claim discovered during investigation rejects on verified refutation', async () => {
  const f = makeEvaluationFixture(),
    records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, f.policy)
  const extra = {
    claimId: 'discovered-core-assertion',
    text: 'An additional core assertion needs verification',
    dimensions: ['resultQuality' as const],
    required: true,
    status: 'unresolved' as const,
    supportingIds: [],
    refutingIds: [],
    reason: 'Discovered while reading the source',
  }
  const service = new EvaluationService(
    store,
    f.policy,
    {
      identity: f.judge,
      async assess(input, runtime, signal) {
        runtime.plan([extra])
        const assessment = await assessWithEvidence(
          input,
          runtime,
          signal,
          f.assessment,
        )
        assessment.checks.push({
          ...extra,
          status: 'refuted',
          refutingIds: [runtime.observations()[0]!.evidenceId],
        })
        return assessment
      },
    },
    createActiveEvidenceTools,
  )
  try {
    const report = await service.evaluate(f.input, new AbortController().signal)
    expect(report.stopReason).toBe('quality_refuted')
    expect(report.decision.kind).toBe('rejected')
    expect(report.decision.reasons).toContain(
      'Required claim refuted: ' + extra.claimId,
    )
  } finally {
    records.close()
  }
})

test('exhausted active budgets remain shared across fresh runs without quality rejection', async () => {
  const f = makeEvaluationFixture(),
    records = new SqliteStore(':memory:')
  const policy = { ...f.policy, maxToolCalls: 1 },
    store = new EvaluationStore(records, policy)
  let checks = 0
  const judge = {
    identity: f.judge,
    async assess(
      input: typeof f.input,
      runtime: JudgeRuntime,
      signal: AbortSignal,
    ) {
      const request = {
        checkId: 'check-' + ++checks,
        claimId: input.requiredChecks[0]!.claimId,
        reason: 'Read missing evidence',
        kind: 'read_source' as const,
        handle: input.evidenceHandles[0]!.handle,
      }
      await runtime.executeRound([request], signal)
      return f.assessment
    },
  }
  const tools = (input: typeof f.input) => ({
    ...createActiveEvidenceTools(input),
    async execute(request: CheckRequest, signal: AbortSignal) {
      const observation = await createActiveEvidenceTools(input).execute(
        request,
        signal,
      )
      return {
        ...observation,
        status: 'unavailable' as const,
        complete: false,
        errorCode: 'LYLFLOW_EVALUATION_READ_FAILED',
      }
    },
  })
  const service = new EvaluationService(store, policy, judge, tools)
  try {
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(
        service.evaluate(f.input, new AbortController().signal),
      ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_INCONCLUSIVE' })
    const usage = store.budget(
      f.candidate.repoId,
      f.candidate.candidateId,
      stableDigest(policy),
    )
    expect(usage).toMatchObject({ calls: 1, rounds: 1 })
    expect(
      records.page(
        'evaluation-reports:' + f.candidate.repoId,
        '',
        10,
        records.maxRecordBytes,
      ),
    ).toHaveLength(0)
  } finally {
    records.close()
  }
})
