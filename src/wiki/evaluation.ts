/** Offline scoring of observed Wiki evidence, actions and outcomes. */
import { z } from 'zod'

const count = z.number().int().nonnegative()
const weight = z.number().finite().nonnegative()
const counts = z.object({
  passed: weight,
  required: weight,
  buildVerified: z.boolean().nullable().optional(),
})
const defaultWeights = {
  content: 0.2,
  retrieval: 0.15,
  trajectory: 0.2,
  tools: 0.15,
  outcome: 0.3,
}
const Weights = z
  .object({
    content: weight,
    retrieval: weight,
    trajectory: weight,
    tools: weight,
    outcome: weight,
  })
  .refine(
    (value) =>
      Math.abs(Object.values(value).reduce((a, b) => a + b, 0) - 1) < 1e-10,
    'Weights must sum to one',
  )
export const EvaluationInput = z.object({
  taskKind: z.enum(['code', 'question']).optional(),
  content: z
    .object({
      supported: count,
      assessed: count,
      covered: count,
      required: count,
      sources: z.object({ valid: count, checked: count }).optional(),
      stale: z.object({ count, checked: count }).optional(),
    })
    .nullable(),
  retrieval: z
    .object({
      ranking: z.array(z.string()),
      relevance: z.record(z.string(), z.number().int().min(0).max(3)),
      k: z.number().int().positive(),
    })
    .nullable(),
  milestones: z.array(
    z.object({
      id: z.string(),
      after: z.array(z.string()),
      weight: z.number().finite().positive().default(1),
    }),
  ),
  observed: z.array(z.string()),
  tools: z
    .object({ useful: count, calls: count, completed: count, required: count })
    .nullable(),
  outcome: counts.nullable(),
  violations: z.array(z.string()),
  weights: Weights.default(defaultWeights),
})

function ratio(n: number, d: number): number {
  if (!Number.isFinite(n) || !Number.isFinite(d) || n < 0 || d < 0 || n > d)
    throw new RangeError('Counts must satisfy 0 <= numerator <= denominator')
  return d === 0 ? 0 : n / d
}
function harmonic(a: number, b: number) {
  return a + b === 0 ? 0 : (2 * a * b) / (a + b)
}

/** Compute precision/recall F1 for useful calls and required actions. */
export function toolF1(
  useful: number,
  calls: number,
  completed: number,
  required: number,
): number {
  return harmonic(ratio(useful, calls), ratio(completed, required))
}

/** Compute evidence-page Recall and graded nDCG at k; duplicate results earn no gain. */
export function retrievalMetrics(
  ranking: string[],
  relevance: Record<string, number>,
  k: number,
) {
  if (!Number.isSafeInteger(k) || k < 1)
    throw new RangeError('k must be positive')
  const grades = Object.values(relevance)
  if (
    grades.some((value) => !Number.isInteger(value) || value < 0 || value > 3)
  )
    throw new RangeError('Relevance grades must be 0..3')
  const seen = new Set<string>()
  let hits = 0
  const firstIndex = ranking.findIndex(
    (id) => Object.hasOwn(relevance, id) && relevance[id]! >= 2,
  )
  const firstRelevantRank = firstIndex < 0 ? null : firstIndex + 1
  const dcg = ranking.slice(0, k).reduce((sum, id, i) => {
    const grade =
      seen.has(id) || !Object.hasOwn(relevance, id) ? 0 : relevance[id]!
    seen.add(id)
    if (grade >= 2) {
      hits++
    }
    return sum + (2 ** grade - 1) / Math.log2(i + 2)
  }, 0)
  const ideal = grades
    .sort((a, b) => b - a)
    .slice(0, k)
    .reduce((sum, g, i) => sum + (2 ** g - 1) / Math.log2(i + 2), 0)
  const evidencePages = grades.filter((g) => g >= 2).length
  return {
    recall: evidencePages ? ratio(hits, evidencePages) : null,
    ndcg: ideal ? dcg / ideal : null,
    firstRelevantRank,
  }
}

/** Score five independent dimensions; absent evidence keeps the total unavailable. */
export function evaluateWiki(raw: z.input<typeof EvaluationInput>) {
  const input = EvaluationInput.parse(raw)
  const blockers = [...input.violations]
  if (input.outcome?.buildVerified === false)
    blockers.push('MANDATORY_BUILD_FAILED')
  const ids = new Set(input.milestones.map((m) => m.id))
  if (
    ids.size !== input.milestones.length ||
    input.milestones.some((m) =>
      m.after.some((id) => !ids.has(id) || id === m.id),
    )
  )
    throw new RangeError('Milestone ids and dependencies must be valid')
  const definitions = new Map(input.milestones.map((m) => [m.id, m]))
  const checked = new Set<string>()
  const pending = new Set<string>()
  function checkDag(id: string): void {
    if (pending.has(id))
      throw new RangeError('Milestone dependencies are cyclic')
    if (checked.has(id)) return
    pending.add(id)
    for (const parent of definitions.get(id)!.after) checkDag(parent)
    pending.delete(id)
    checked.add(id)
  }
  for (const id of ids) checkDag(id)
  const valid = new Set<string>()
  for (const action of input.observed) {
    const milestone = definitions.get(action)
    if (!milestone) continue
    if (milestone.after.every((id) => valid.has(id))) valid.add(action)
    else blockers.push('MILESTONE_ORDER:' + action)
  }
  const retrieval =
    input.retrieval &&
    retrievalMetrics(
      input.retrieval.ranking,
      input.retrieval.relevance,
      input.retrieval.k,
    )
  // Validate annotated counts even when a denominator leaves the dimension unavailable.
  const content = input.content && [
    ratio(input.content.supported, input.content.assessed),
    ratio(input.content.covered, input.content.required),
  ]
  const sourceValidity =
    input.content?.sources &&
    ratio(input.content.sources.valid, input.content.sources.checked)
  const staleRate =
    input.content?.stale &&
    ratio(input.content.stale.count, input.content.stale.checked)
  const contentMetrics = {
    support: input.content?.assessed ? content![0]! : null,
    coverage: input.content?.required ? content![1]! : null,
    sourceValidity: input.content?.sources?.checked ? sourceValidity! : null,
    staleRate: input.content?.stale?.checked ? staleRate! : null,
  }
  const tools =
    input.tools &&
    toolF1(
      input.tools.useful,
      input.tools.calls,
      input.tools.completed,
      input.tools.required,
    )
  const outcome =
    input.outcome && ratio(input.outcome.passed, input.outcome.required)
  const totalWeight = input.milestones.reduce((sum, m) => sum + m.weight, 0)
  const dimensions = {
    content:
      content && input.content!.assessed && input.content!.required
        ? harmonic(content[0]!, content[1]!)
        : null,
    retrieval:
      retrieval && retrieval.recall !== null && retrieval.ndcg !== null
        ? (retrieval.recall + retrieval.ndcg) / 2
        : null,
    trajectory: totalWeight
      ? input.milestones.reduce(
          (sum, m) => sum + (valid.has(m.id) ? m.weight : 0),
          0,
        ) / totalWeight
      : null,
    tools: input.tools && input.tools.required ? tools : null,
    outcome:
      input.outcome &&
      input.outcome.required &&
      (input.taskKind !== 'code' || input.outcome.buildVerified === true)
        ? outcome
        : null,
  }
  const values = Object.values(dimensions)
  const weights = Object.values(input.weights)
  const total =
    values.some((v) => v === null) || blockers.length
      ? null
      : 100 *
        values.reduce<number>(
          (sum, value, i) => sum + (value ?? 0) * weights[i]!,
          0,
        )
  return {
    dimensions,
    total,
    blockers,
    contentMetrics,
    retrievalMetrics: retrieval,
  }
}

const NumericTask = z
  .object({
    taskId: z.string().min(1),
    baseline: z.array(z.number().finite()).nonempty(),
    candidate: z.array(z.number().finite()).nonempty(),
  })
  .refine(
    (task) => task.baseline.length === task.candidate.length,
    'Task repetitions must be paired',
  )
const BinaryTask = z.object({
  taskId: z.string().min(1),
  baseline: z.boolean(),
  candidate: z.boolean(),
})

function uniqueTasks(tasks: { taskId: string }[]): void {
  if (new Set(tasks.map((task) => task.taskId)).size !== tasks.length)
    throw new RangeError('Task ids must identify independent, unique clusters')
}
function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value / values.length, 0)
}

/** Task-level paired percentile bootstrap; repeats stay together and each task has equal weight.
 * @param raw Independently identified tasks with matched baseline and candidate repetitions.
 * @param options Reproducible sampling seed and number of resamples for the 95% interval.
 * @returns Candidate-minus-baseline mean difference and 95% percentile interval, without a significance claim.
 */
export function pairedBootstrap(
  raw: z.input<typeof NumericTask>[],
  options: { resamples?: number; seed?: number } = {},
) {
  const tasks = z.array(NumericTask).min(2).parse(raw)
  uniqueTasks(tasks)
  const { resamples, seed } = z
    .object({
      resamples: z.number().int().min(100).default(10000),
      seed: z.number().int().min(0).max(0xffffffff).default(42),
    })
    .parse(options)
  let state = seed
  function random(): number {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
  const differences = tasks.map(
    (task) => mean(task.candidate) - mean(task.baseline),
  )
  const samples = Array.from({ length: resamples }, () => {
    let sum = 0
    for (let i = 0; i < tasks.length; i++)
      sum += differences[Math.floor(random() * tasks.length)]! / tasks.length
    return sum
  }).sort((a, b) => a - b)
  function percentile(p: number): number {
    const index = (samples.length - 1) * p
    const lower = Math.floor(index)
    return (
      samples[lower]! +
      (samples[Math.ceil(index)]! - samples[lower]!) * (index - lower)
    )
  }
  return {
    difference: mean(differences),
    interval: [percentile(0.025), percentile(0.975)],
    tasks: tasks.length,
    resamples,
    seed,
    method: 'paired-task-percentile',
  }
}

/** Exact two-sided McNemar test on one prespecified binary outcome per independent task.
 * @param raw Matched task outcomes; repeated runs must first use a prespecified task-level decision rule.
 * @returns Discordant pair counts and exact binomial p-value.
 */
export function exactMcNemar(raw: z.input<typeof BinaryTask>[]) {
  const tasks = z.array(BinaryTask).nonempty().parse(raw)
  uniqueTasks(tasks)
  const baselineOnly = tasks.filter(
    (task) => task.baseline && !task.candidate,
  ).length
  const candidateOnly = tasks.filter(
    (task) => !task.baseline && task.candidate,
  ).length
  const n = baselineOnly + candidateOnly
  const k = Math.min(baselineOnly, candidateOnly)
  // Sum in log space so balanced tables remain stable when 2 ** -n underflows.
  let logTerm = -n * Math.LN2
  let logTail = logTerm
  for (let i = 1; i <= k; i++) {
    logTerm += Math.log(n - i + 1) - Math.log(i)
    const largest = Math.max(logTail, logTerm)
    logTail =
      largest +
      Math.log(Math.exp(logTail - largest) + Math.exp(logTerm - largest))
  }
  return {
    baselineOnly,
    candidateOnly,
    pValue: Math.min(1, 2 * Math.exp(logTail)),
    tasks: tasks.length,
  }
}
