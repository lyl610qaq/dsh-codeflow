import { expect, test } from 'vitest'
import { InvestigationController } from '../src/evaluation/investigation.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import type { EvidenceObservation } from '../src/evaluation/types.ts'

test('reserves calls before execution and shares exhausted budgets across runs', async () => {
  const f = makeEvaluationFixture()
  const records = new SqliteStore(':memory:', 4096)
  const policy = { ...f.policy, maxToolCalls: 1 }
  const store = new EvaluationStore(records, policy)
  let calls = 0
  const controller = new InvestigationController(store, policy, {
    async execute(request): Promise<EvidenceObservation> {
      calls++
      expect(
        store.budget(
          f.input.candidate.repoId,
          f.input.candidate.candidateId,
          state.policyDigest,
        )?.calls,
      ).toBe(1)
      return {
        evidenceId: 'observation-1',
        checkId: request.checkId,
        repoId: f.input.candidate.repoId,
        locator: 'raw/source-1.md',
        digest: 'digest',
        kind: request.kind,
        version: 'v1',
        observedAt: new Date().toISOString(),
        status: 'available',
        excerpt: 'Source',
        complete: true,
      }
    },
  })
  const state = controller.open(f.input, { provider: 'test', model: 'test' })
  const request = {
    checkId: 'one',
    claimId: f.input.requiredChecks[0]!.claimId,
    reason: 'Verify source',
    kind: 'read_source' as const,
    handle: 'grant',
  }
  await controller.executeRound(
    state.runId,
    [request],
    AbortSignal.timeout(1000),
  )
  await controller.executeRound(
    state.runId,
    [request],
    AbortSignal.timeout(1000),
  )
  expect(calls).toBe(1)
  const restarted = controller.open(f.input, {
    provider: 'test',
    model: 'test',
  })
  await expect(
    controller.executeRound(
      restarted.runId,
      [{ ...request, checkId: 'two' }],
      AbortSignal.timeout(1000),
    ),
  ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_INCONCLUSIVE' })
  expect(controller.state(restarted.runId).stopReason).toBe('budget_exhausted')
  records.close()
})

test('a high score without an active observation remains inconclusive', () => {
  const f = makeEvaluationFixture()
  const records = new SqliteStore(':memory:', 4096)
  const controller = new InvestigationController(
    new EvaluationStore(records, f.policy),
    f.policy,
    {
      async execute() {
        throw new Error('Unexpected call')
      },
    },
  )
  const state = controller.open(f.input, { provider: 'test', model: 'test' })
  expect(() => controller.finish(state.runId, f.assessment)).toThrowError(
    expect.objectContaining({ code: 'LYLFLOW_EVALUATION_INCONCLUSIVE' }),
  )
  records.close()
})

test.each(['finding', 'claim', 'score'])(
  'a search miss cannot establish a %s refutation',
  async (kind) => {
    const f = makeEvaluationFixture()
    const records = new SqliteStore(':memory:', 4096)
    const controller = new InvestigationController(
      new EvaluationStore(records, f.policy),
      f.policy,
      {
        async execute(request) {
          return {
            evidenceId: 'search-miss',
            checkId: request.checkId,
            repoId: f.candidate.repoId,
            locator: 'projects/repo-' + f.candidate.repoId,
            digest: 'snapshot',
            kind: 'search_wiki',
            version: 'corpus',
            observedAt: new Date().toISOString(),
            status: 'available',
            excerpt: 'No ranked match; absence is not authoritative',
            complete: true,
            comparisonScope: {
              pageIds: [],
              complete: true,
              emptyProject: false,
            },
          }
        },
      },
    )
    try {
      const run = controller.open(f.input, f.judge)
      await controller.executeRound(
        run.runId,
        [
          {
            checkId: 'search',
            claimId: f.input.requiredChecks[0]!.claimId,
            reason: 'Find support',
            kind: 'search_wiki',
            handle: 'search-grant',
            query: 'support',
          },
        ],
        AbortSignal.timeout(1000),
      )
      const result = structuredClone(f.assessment)
      for (const key of [
        'resultQuality',
        'sourceCredibility',
        'completeness',
        'consistency',
      ] as const)
        result.dimensions[key] = {
          status: 'unavailable',
          score: null,
          reason: 'No verified content evidence',
          evidenceIds: [],
        }
      result.checks = f.input.requiredChecks
      if (kind === 'finding')
        result.findings = [
          {
            code: 'missing_critical_citation',
            message: 'No ranked support found',
            evidenceIds: ['search-miss'],
          },
        ]
      if (kind === 'claim')
        result.checks = [
          {
            ...f.input.requiredChecks[0]!,
            status: 'refuted',
            refutingIds: ['search-miss'],
          },
        ]
      if (kind === 'score')
        result.dimensions.resultQuality = {
          status: 'scored',
          score: 20,
          reason: 'No search match',
          evidenceIds: ['search-miss'],
        }
      expect(() => controller.finish(run.runId, result)).toThrowError(
        expect.objectContaining({ code: 'LYLFLOW_EVALUATION_INCONCLUSIVE' }),
      )
      expect(controller.state(run.runId).stopReason).toBe(
        'evidence_unavailable',
      )
    } finally {
      records.close()
    }
  },
)

test('two concurrent runs reserve from the same candidate budget atomically', async () => {
  const f = makeEvaluationFixture()
  const records = new SqliteStore(':memory:', 4096)
  const policy = { ...f.policy, maxToolCalls: 1 }
  const store = new EvaluationStore(records, policy)
  let settle!: (value: EvidenceObservation) => void
  const port = {
    execute: () =>
      new Promise<EvidenceObservation>((resolve) => {
        settle = resolve
      }),
  }
  const first = new InvestigationController(store, policy, port)
  const second = new InvestigationController(store, policy, port)
  const a = first.open(f.input, f.judge),
    b = second.open(f.input, f.judge)
  const request = {
    checkId: 'first',
    claimId: f.input.requiredChecks[0]!.claimId,
    reason: 'Verify source',
    kind: 'read_source' as const,
    handle: 'grant',
  }
  const pending = first.executeRound(
    a.runId,
    [request],
    AbortSignal.timeout(1000),
  )
  await expect(
    second.executeRound(
      b.runId,
      [{ ...request, checkId: 'second' }],
      AbortSignal.timeout(1000),
    ),
  ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_INCONCLUSIVE' })
  settle({
    evidenceId: 'first',
    checkId: 'first',
    repoId: f.input.candidate.repoId,
    locator: f.input.sources[0]!.ref.locator,
    digest: 'fixed',
    kind: 'read_source',
    version: 'fixed',
    observedAt: new Date().toISOString(),
    status: 'available',
    excerpt: 'fixed',
    complete: true,
  })
  await pending
  expect(
    store.budget(
      f.input.candidate.repoId,
      f.input.candidate.candidateId,
      a.policyDigest,
    )?.calls,
  ).toBe(1)
  records.close()
})

test('a new Host marks interrupted calls unknown and retains the elapsed budget', () => {
  const f = makeEvaluationFixture()
  const records = new SqliteStore(':memory:', 4096)
  const store = new EvaluationStore(records, f.policy)
  const controller = new InvestigationController(store, f.policy, {
    async execute() {
      throw Error('Not called')
    },
  })
  const prior = controller.open(f.input, f.judge)
  store.saveCheck(f.input.candidate.repoId, {
    runId: prior.runId,
    request: {
      checkId: 'interrupted',
      claimId: f.input.requiredChecks[0]!.claimId,
      reason: 'Interrupted read',
      kind: 'read_source',
      handle: 'grant',
    },
    round: 1,
    state: 'started',
  })
  store.records.put(
    'evaluation-checkpoints:' + f.input.candidate.repoId,
    prior.runId,
    { ownerId: 'previous-host', at: Date.now() - 1000 },
  )
  const next = controller.open(f.input, f.judge)
  expect(
    store.checks(f.input.candidate.repoId, prior.runId, '', 10).items[0]!.state,
  ).toBe('unknown')
  expect(next.usage.elapsedMs).toBeGreaterThanOrEqual(1000)
  expect(
    store.investigation(f.input.candidate.repoId, prior.runId)?.stopReason,
  ).toBe('infra_error')
  records.close()
})

test('actual model usage accumulates across retries and missing usage stays unknown', () => {
  const f = makeEvaluationFixture(),
    records = new SqliteStore(':memory:', 4096)
  const store = new EvaluationStore(records, f.policy)
  const tools = {
    async execute(): Promise<EvidenceObservation> {
      throw Error('No tool execution expected')
    },
  }
  try {
    const first = new InvestigationController(store, f.policy, tools)
    const run = first.open(f.input, f.judge)
    first.recordUsage(run.runId, 11, 3)
    first.recordUsage(run.runId, 7, 2)
    expect(first.state(run.runId).usage).toMatchObject({
      inputTokens: 18,
      outputTokens: 5,
    })
    const restarted = new InvestigationController(store, f.policy, tools)
    const next = restarted.open(f.input, f.judge)
    restarted.recordUsage(next.runId, 5, 1)
    expect(restarted.state(next.runId).usage).toMatchObject({
      inputTokens: 23,
      outputTokens: 6,
    })
    restarted.recordUsage(next.runId, null, 2)
    expect(restarted.state(next.runId).usage).toMatchObject({
      inputTokens: null,
      outputTokens: 8,
    })
    restarted.recordUsage(next.runId, 100, null)
    expect(restarted.state(next.runId).usage).toMatchObject({
      inputTokens: null,
      outputTokens: null,
    })
    first.plan(run.runId, [])
    expect(first.state(run.runId).usage).toMatchObject({
      inputTokens: null,
      outputTokens: null,
    })
  } finally {
    records.close()
  }
})
