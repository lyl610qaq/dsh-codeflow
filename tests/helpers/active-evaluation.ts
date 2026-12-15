/** Explicit active-check doubles for service units and workflow tests without an LLM. */
import { randomUUID } from 'node:crypto'
import type { EvidenceTools } from '../../src/evaluation/evidence-tools.ts'
import type { JudgePort, JudgeRuntime } from '../../src/evaluation/judge.ts'
import type {
  EvaluationInput,
  JudgeAssessment,
  JudgeIdentity,
  EvidenceObservation,
  CheckRequest,
} from '../../src/evaluation/types.ts'
import { digest } from '../../src/ids.ts'

/** Build a pure fake Host reader; production handle authorization is tested separately. */
export function createActiveEvidenceTools(
  input: EvaluationInput,
): Pick<EvidenceTools, 'execute' | 'validateInvestigationEvidence'> {
  return {
    async execute(request, signal) {
      signal.throwIfAborted()
      const handle = input.evidenceHandles.find(
        (handle) =>
          handle.handle === request.handle && handle.kind === request.kind,
      )
      const source = input.sources.find(
        (source) => source.ref.locator === handle?.locator,
      )
      const excerpt = source?.body ?? input.rules.body
      return {
        evidenceId: randomUUID(),
        checkId: request.checkId,
        repoId: input.candidate.repoId,
        locator: handle?.locator ?? 'unavailable',
        digest: digest(excerpt),
        kind: request.kind,
        version: handle?.version ?? 'unavailable',
        observedAt: new Date().toISOString(),
        status: handle ? 'available' : 'unavailable',
        excerpt,
        complete: !!handle,
        ...(request.kind === 'search_wiki'
          ? {
              comparisonScope: {
                pageIds: [
                  ...input.related.map((page) => page.pageId),
                  ...(input.previous ? [input.previous.pageId] : []),
                ],
                complete: true,
                emptyProject:
                  input.previous === null && input.related.length === 0,
              },
            }
          : {}),
      }
    },
    async validateInvestigationEvidence(_repoId, _runId, signal) {
      signal.throwIfAborted()
      return { valid: true, evidenceVersions: [] }
    },
  }
}

/** Ask for actual runtime observations before constructing a supported assessment. */
export async function assessWithEvidence(
  input: EvaluationInput,
  runtime: JudgeRuntime,
  signal: AbortSignal,
  assessment: JudgeAssessment,
): Promise<JudgeAssessment> {
  const claims = input.requiredChecks.length
    ? input.requiredChecks
    : [
        {
          claimId: 'fixture-source',
          text: 'Verify the cited source',
          dimensions: ['resultQuality' as const],
          required: true,
          status: 'unresolved' as const,
          supportingIds: [],
          refutingIds: [],
          reason: 'Read source',
        },
      ]
  if (!input.requiredChecks.length) runtime.plan(claims)
  const selected = claims.flatMap((claim) => {
    const matching =
      input.evidenceHandles.find((handle) =>
        claim.claimId === 'rules'
          ? handle.locator.startsWith('project-rules:')
          : claim.claimId === 'comparison'
            ? handle.kind === 'search_wiki'
            : claim.claimId.startsWith('source:')
              ? input.sources.find(
                  (source) => source.ref.id === claim.claimId.slice(7),
                )?.ref.locator === handle.locator
              : handle.kind === 'read_source' &&
                !handle.locator.startsWith('project-rules:'),
      ) ?? input.evidenceHandles[0]
    if (!matching)
      throw Error('Active fixture requires an explicit Host evidence handle')
    const request: CheckRequest = {
      checkId: randomUUID(),
      claimId: claim.claimId,
      reason: claim.reason,
      kind: matching.kind,
      handle: matching.handle,
      ...(matching.kind === 'search_wiki'
        ? { query: input.candidate.title }
        : {}),
    }
    const reads = [{ claim, handle: matching, request }]
    if (claim.claimId === 'comparison' && input.previous) {
      const previous = input.evidenceHandles.find(
        (handle) =>
          handle.kind === 'read_wiki' &&
          handle.locator === input.previous!.pageId,
      )
      if (previous)
        reads.push({
          claim,
          handle: previous,
          request: {
            checkId: randomUUID(),
            claimId: claim.claimId,
            reason: 'Compare the complete target previous version',
            kind: previous.kind,
            handle: previous.handle,
          },
        })
    }
    return reads
  })
  const observations = await runtime.executeRound(
    selected.map((item) => item.request),
    signal,
  )
  const result = structuredClone(assessment)
  const ids = new Map<string, string>()
  selected.forEach((item, index) => {
    const observation = observations[index]!
    for (const source of input.sources)
      if (source.ref.locator === item.handle.locator)
        ids.set(source.ref.id, observation.evidenceId)
  })
  const replace = (references: string[]) =>
    references.map((id) => ids.get(id) ?? id)
  for (const dimension of Object.values(result.dimensions))
    dimension.evidenceIds = replace(dimension.evidenceIds)
  for (const finding of result.findings)
    finding.evidenceIds = replace(finding.evidenceIds)
  for (const call of result.toolCalls)
    call.evidenceIds = replace(call.evidenceIds)
  result.change.evidenceIds = replace(result.change.evidenceIds)
  result.checks = claims.map((claim) => {
    const matching: EvidenceObservation[] = selected.flatMap((item, index) =>
      item.claim.claimId === claim.claimId ? [observations[index]!] : [],
    )
    const available = matching.filter(
      (observation) =>
        observation.status === 'available' && observation.complete,
    )
    return {
      ...claim,
      status: available.length === matching.length ? 'supported' : 'unresolved',
      supportingIds: available.map((observation) => observation.evidenceId),
      refutingIds: [],
      reason: 'Explicit fixture check returned the cited evidence',
    }
  })
  return result
}

/** Wrap a chosen semantic answer with explicit runtime checks; zero-check tests use a plain JudgePort. */
export function createActiveJudge(
  identity: JudgeIdentity,
  assessment: JudgeAssessment | ((input: EvaluationInput) => JudgeAssessment),
): JudgePort {
  return {
    identity,
    async assess(input, runtime, signal) {
      return assessWithEvidence(
        input,
        runtime,
        signal,
        typeof assessment === 'function' ? assessment(input) : assessment,
      )
    },
  }
}
