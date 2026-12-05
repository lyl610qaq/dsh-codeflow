import { expect, test } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  evaluateWiki,
  retrievalMetrics,
  toolF1,
  pairedBootstrap,
  exactMcNemar,
} from '../src/wiki/evaluation.ts'

test('scores retrieval and necessary tool actions without rewarding cheap failure', () => {
  expect(retrievalMetrics(['a', 'x'], { a: 3, b: 3 }, 2).recall).toBe(0.5)
  expect(toolF1(3, 4, 2, 3)).toBeCloseTo(0.705882)
  expect(toolF1(0, 0, 0, 3)).toBe(0)
})

test('blocks publication before independent verification and preserves missing evidence', () => {
  const result = evaluateWiki({
    content: { supported: 8, assessed: 10, covered: 4, required: 5 },
    retrieval: { ranking: ['a'], relevance: { a: 3 }, k: 5 },
    milestones: [
      { id: 'verify', after: [] },
      { id: 'publish', after: ['verify'] },
    ],
    observed: ['publish', 'verify'],
    tools: { useful: 3, calls: 4, completed: 2, required: 3 },
    outcome: null,
    violations: [],
  })
  expect(result.total).toBeNull()
  expect(result.blockers).toContain('MILESTONE_ORDER:publish')
  expect(result.dimensions.outcome).toBeNull()
})

test('complete supported execution produces a full score; malformed counts fail', () => {
  expect(
    evaluateWiki({
      content: { supported: 1, assessed: 1, covered: 1, required: 1 },
      retrieval: { ranking: ['a'], relevance: { a: 3 }, k: 5 },
      milestones: [{ id: 'verify', after: [] }],
      observed: ['verify'],
      tools: { useful: 1, calls: 1, completed: 1, required: 1 },
      outcome: { passed: 1, required: 1 },
      violations: [],
    }).total,
  ).toBe(100)
  expect(() => toolF1(4, 3, 1, 1)).toThrow()
})

const complete = () => ({
  content: { supported: 1, assessed: 1, covered: 1, required: 1 },
  retrieval: { ranking: ['a'], relevance: { a: 3 }, k: 5 },
  milestones: [{ id: 'verify', after: [] }],
  observed: ['verify'],
  tools: { useful: 1, calls: 1, completed: 1, required: 1 },
  outcome: { passed: 1, required: 1 },
  violations: [],
})

test('empty annotations remain unavailable rather than becoming measured zeroes', () => {
  const result = evaluateWiki({
    ...complete(),
    content: { supported: 0, assessed: 0, covered: 0, required: 0 },
    retrieval: { ranking: [], relevance: {}, k: 5 },
    tools: { useful: 0, calls: 0, completed: 0, required: 0 },
    outcome: { passed: 0, required: 0 },
  })
  expect(result.dimensions).toMatchObject({
    content: null,
    retrieval: null,
    tools: null,
    outcome: null,
  })
  expect(result.total).toBeNull()
})

test('code outcomes require independent build evidence and failed mandatory checks block publication', () => {
  const missing = evaluateWiki({ ...complete(), taskKind: 'code' })
  expect(missing.dimensions.outcome).toBeNull()
  expect(missing.total).toBeNull()
  const failed = evaluateWiki({
    ...complete(),
    taskKind: 'code',
    outcome: { passed: 1, required: 1, buildVerified: false },
  })
  expect(failed.blockers).toContain('MANDATORY_BUILD_FAILED')
  expect(failed.total).toBeNull()
  expect(
    evaluateWiki({
      ...complete(),
      taskKind: 'code',
      outcome: { passed: 1, required: 1, buildVerified: true },
    }).total,
  ).toBe(100)
})

test('source validity and staleness remain separate from content support and coverage', () => {
  const result = evaluateWiki({
    ...complete(),
    content: {
      supported: 1,
      assessed: 1,
      covered: 1,
      required: 1,
      sources: { valid: 3, checked: 4 },
      stale: { count: 1, checked: 5 },
    },
  })
  expect(result.contentMetrics).toEqual({
    support: 1,
    coverage: 1,
    sourceValidity: 0.75,
    staleRate: 0.2,
  })
  expect(result.dimensions.content).toBe(1)
})

test('negative annotation counts fail even if other evidence is missing', () => {
  expect(() =>
    evaluateWiki({
      ...complete(),
      content: { supported: 1, assessed: 0, covered: 0, required: 0 },
    }),
  ).toThrow()
})

test('navigation matches do not substitute for retrieving evidence pages', () => {
  const result = retrievalMetrics(
    ['directory', 'a', 'a'],
    { directory: 1, a: 3, b: 2 },
    3,
  )
  expect(result.recall).toBe(0.5)
  expect(result.firstRelevantRank).toBe(2)
  expect(result.ndcg).toBeCloseTo(
    (1 + 7 / Math.log2(3)) / (7 + 3 / Math.log2(3) + 1 / 2),
  )
})

test('unannotated page ids cannot inherit relevance from Object.prototype', () => {
  const result = retrievalMetrics(['toString', 'a'], { a: 3 }, 2)
  expect(result.ndcg).toBeCloseTo(1 / Math.log2(3))
})

test('first evidence rank remains observable beyond the scoring cutoff', () => {
  expect(retrievalMetrics(['x', 'a'], { a: 3 }, 1).firstRelevantRank).toBe(2)
})

test('rejects cyclic milestone definitions instead of treating impossible prerequisites as observations', () => {
  expect(() =>
    evaluateWiki({
      ...complete(),
      milestones: [
        { id: 'a', after: ['b'] },
        { id: 'b', after: ['a'] },
      ],
    }),
  ).toThrow(/cyclic/i)
})

test('scores required milestones by weight without constraining independent actions', () => {
  const result = evaluateWiki({
    ...complete(),
    milestones: [
      { id: 'read', after: [], weight: 1 },
      { id: 'check', after: [], weight: 3 },
    ],
    observed: ['check'],
  })
  expect(result.dimensions.trajectory).toBe(0.75)
  expect(result.blockers).toEqual([])
})

test('experiment weights must cover all dimensions and sum to one', () => {
  const weights = {
    content: 0,
    retrieval: 0,
    trajectory: 0,
    tools: 0,
    outcome: 1,
  }
  expect(
    evaluateWiki({
      ...complete(),
      content: { supported: 0, assessed: 1, covered: 0, required: 1 },
      weights,
    }).total,
  ).toBe(100)
  expect(() =>
    evaluateWiki({ ...complete(), weights: { ...weights, outcome: 0.5 } }),
  ).toThrow(/weights/i)
})

test('paired bootstrap gives equal weight to tasks and keeps repeats in task clusters', () => {
  const tasks = [
    { taskId: 'a', baseline: [0, 0, 0], candidate: [1, 1, 1] },
    { taskId: 'b', baseline: [1], candidate: [0] },
  ]
  const result = pairedBootstrap(tasks, { resamples: 1000, seed: 42 })
  expect(result.difference).toBe(0)
  expect(result.interval).toEqual([-1, 1])
  expect(result.tasks).toBe(2)
  expect(pairedBootstrap(tasks, { resamples: 1000, seed: 42 })).toEqual(result)
})

test('bootstrap rejects missing pairs and duplicate task clusters', () => {
  expect(() =>
    pairedBootstrap([{ taskId: 'a', baseline: [1], candidate: [] }]),
  ).toThrow(/paired|array/i)
  expect(() =>
    pairedBootstrap([
      { taskId: 'a', baseline: [1], candidate: [1] },
      { taskId: 'a', baseline: [1], candidate: [1] },
    ]),
  ).toThrow()
  expect(() => pairedBootstrap([])).toThrow()
})

test('exact McNemar uses discordant independent task pairs and handles agreement', () => {
  const pairs = Array.from({ length: 6 }, (_, i) => ({
    taskId: String(i),
    baseline: false,
    candidate: true,
  }))
  expect(exactMcNemar(pairs)).toMatchObject({
    baselineOnly: 0,
    candidateOnly: 6,
    tasks: 6,
  })
  expect(exactMcNemar(pairs).pValue).toBeCloseTo(0.03125, 12)
  expect(
    exactMcNemar([{ taskId: 'same', baseline: true, candidate: true }]).pValue,
  ).toBe(1)
  expect(() => exactMcNemar([...pairs, pairs[0]!])).toThrow()
})

test('evaluation CLI exposes clustered comparisons without launching a product app', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wiki-evaluation-'))
  try {
    const path = join(root, 'pairs.jsonl')
    await writeFile(
      path,
      [
        { taskId: 'a', baseline: [0, 0, 0], candidate: [1, 1, 1] },
        { taskId: 'b', baseline: [0, 0, 0], candidate: [1, 1, 1] },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n'),
    )
    const { stdout } = await promisify(execFile)(process.execPath, [
      'scripts/evaluate-wiki.ts',
      '--bootstrap',
      path,
    ])
    expect(JSON.parse(stdout)).toMatchObject({
      difference: 1,
      interval: [1, 1],
      tasks: 2,
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('evaluation CLI reports physical JSONL line numbers including blank lines', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wiki-evaluation-'))
  try {
    const path = join(root, 'invalid.jsonl')
    await writeFile(path, '\n\ninvalid')
    await expect(
      promisify(execFile)(process.execPath, ['scripts/evaluate-wiki.ts', path]),
    ).rejects.toThrow(/line 3/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
