/** Host-owned investigation reservations, immutable observations and evidence completion. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { LylflowError } from '../error.ts'
import { evaluationFingerprint, stableDigest } from './rules.ts'
import { CheckRequest, ClaimCheck } from './types.ts'
import type {
  EvaluationInput,
  EvidenceObservation,
  InvestigationState,
  InvestigationStopReason,
  JudgeAssessment,
  JudgeIdentity,
} from './types.ts'
import type { EvaluationPolicy } from './policy.ts'
import type { EvaluationStore } from './store.ts'

const ownerId = randomUUID()
const Checkpoint = z.object({ ownerId: z.string(), at: z.number() })

/** Readers settle only after their owned processes and readers have stopped. */
export interface InvestigationTools {
  execute(
    request: CheckRequest,
    signal: AbortSignal,
  ): Promise<EvidenceObservation>
  verificationHandle?(request: CheckRequest): string
}

/** Required claims cannot be removed or weakened by a model's plan. */
export class InvestigationController {
  private readonly runs = new Map<
    string,
    { input: EvaluationInput; repoId: string; checkpoint: number }
  >()
  private readonly busy = new Set<string>()
  constructor(
    readonly store: EvaluationStore,
    readonly policy: EvaluationPolicy,
    readonly tools: InvestigationTools,
  ) {}

  /** Start an auditable run using the candidate's cumulative policy budget. */
  open(input: EvaluationInput, identity: JudgeIdentity): InvestigationState {
    const repoId = input.candidate.repoId
    const policyDigest = stableDigest(this.policy)
    const previous = this.store.records.get(
      'evaluation-task-investigations:' + repoId,
      input.candidate.taskId,
      z.object({ candidateId: z.string(), runId: z.string() }),
    )
    let interruptedVerification = false
    if (previous?.candidateId === input.candidate.candidateId) {
      const prior = this.store.investigation(repoId, previous.runId)
      const checkpoint = this.store.records.get(
        'evaluation-checkpoints:' + repoId,
        previous.runId,
        Checkpoint,
      )
      if (
        prior?.policyDigest === policyDigest &&
        checkpoint?.ownerId !== ownerId &&
        ['planned', 'checking', 'synthesizing'].includes(prior.status)
      ) {
        this.store.transaction(() => {
          let cursor = ''
          do {
            const page = this.store.checks(repoId, previous.runId, cursor, 1000)
            for (const check of page.items)
              if (check.state === 'started' || check.state === 'unknown') {
                this.store.saveCheck(repoId, { ...check, state: 'unknown' })
                interruptedVerification ||=
                  check.request.kind === 'run_verification'
              }
            cursor = page.nextCursor ?? ''
          } while (cursor)
          const usage =
            this.store.budget(
              repoId,
              input.candidate.candidateId,
              policyDigest,
            ) ?? prior.usage
          usage.elapsedMs += Math.min(
            this.policy.timeoutMs,
            Math.max(0, Date.now() - (checkpoint?.at ?? Date.now())),
          )
          usage.inputTokens = null
          usage.outputTokens = null
          this.store.records.put(
            'evaluation-token-coverage:' + repoId,
            stableDigest([input.candidate.candidateId, policyDigest]),
            { inputComplete: false, outputComplete: false },
          )
          prior.usage = usage
          prior.status = 'failed'
          prior.stopReason = 'infra_error'
          this.store.saveInvestigation(repoId, prior)
          this.store.saveBudget(
            repoId,
            input.candidate.candidateId,
            policyDigest,
            usage,
          )
        })
      }
    }
    const state: InvestigationState = {
      runId: randomUUID(),
      requestFingerprint: evaluationFingerprint(input, this.policy, identity),
      policyDigest,
      status: 'planned',
      checks: structuredClone(input.requiredChecks),
      evidenceIds: [],
      usage: this.store.budget(
        repoId,
        input.candidate.candidateId,
        policyDigest,
      ) ?? {
        calls: 0,
        rounds: 0,
        evidenceBytes: 0,
        verificationRuns: 0,
        elapsedMs: 0,
        inputTokens: null,
        outputTokens: null,
      },
    }
    this.store.transaction(() => {
      this.store.saveInput(state.runId, input)
      this.store.saveInvestigation(repoId, state)
      this.store.saveBudget(
        repoId,
        input.candidate.candidateId,
        policyDigest,
        state.usage,
      )
      this.store.records.put(
        'evaluation-task-investigations:' + repoId,
        input.candidate.taskId,
        {
          candidateId: input.candidate.candidateId,
          runId: state.runId,
          status: state.status,
          usage: state.usage,
        },
      )
    })
    this.runs.set(state.runId, { input, repoId, checkpoint: Date.now() })
    this.store.records.put('evaluation-checkpoints:' + repoId, state.runId, {
      ownerId,
      at: Date.now(),
    })
    if (interruptedVerification) {
      this.fail(state.runId, 'evidence_unavailable')
      throw new LylflowError(
        'EVALUATION_INCONCLUSIVE',
        'Interrupted verification has an unknown process outcome; inspect and resolve its quarantine before retrying',
      )
    }
    return state
  }

  /** Read the latest persisted state of an owned run. */
  state(runId: string): InvestigationState {
    const context = this.context(runId)
    const state = this.store.investigation(context.repoId, runId)
    if (!state)
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Investigation state is missing',
      )
    return state
  }

  /** Add one actual provider call's usage; any missing count keeps that cumulative direction unknown.
   * @param runId Current investigation, sharing counters with all retries of its candidate and policy.
   * @param inputTokens Reported input tokens, or null when the provider omitted them.
   * @param outputTokens Reported output tokens, or null when the provider omitted them.
   */
  recordUsage(
    runId: string,
    inputTokens: number | null,
    outputTokens: number | null,
  ): void {
    const context = this.context(runId)
    this.store.transaction(() => {
      const state = this.state(runId)
      const usage =
        this.store.budget(
          context.repoId,
          context.input.candidate.candidateId,
          state.policyDigest,
        ) ?? state.usage
      const key = stableDigest([
        context.input.candidate.candidateId,
        state.policyDigest,
      ])
      const previous = this.store.records.get(
        'evaluation-token-coverage:' + context.repoId,
        key,
        z.object({ inputComplete: z.boolean(), outputComplete: z.boolean() }),
      )
      const inputComplete =
        (previous?.inputComplete ?? true) && inputTokens !== null
      const outputComplete =
        (previous?.outputComplete ?? true) && outputTokens !== null
      usage.inputTokens = inputComplete
        ? (usage.inputTokens ?? 0) + inputTokens!
        : null
      usage.outputTokens = outputComplete
        ? (usage.outputTokens ?? 0) + outputTokens!
        : null
      this.store.records.put(
        'evaluation-token-coverage:' + context.repoId,
        key,
        { inputComplete, outputComplete },
      )
      this.store.saveBudget(
        context.repoId,
        context.input.candidate.candidateId,
        state.policyDigest,
        usage,
      )
      state.usage = usage
      this.save(runId, state)
    })
  }

  /** Merge additional claims while preserving every Host-required definition. */
  plan(runId: string, claims: ClaimCheck[]): void {
    const state = this.state(runId)
    const definitions = new Map(
      state.checks.map((claim) => [claim.claimId, claim]),
    )
    for (const raw of claims) {
      const claim = ClaimCheck.parse(raw)
      const previous = definitions.get(claim.claimId)
      if (
        previous?.required &&
        (claim.text !== previous.text ||
          !claim.required ||
          previous.dimensions.some((key) => !claim.dimensions.includes(key)))
      )
        throw new LylflowError(
          'EVALUATION_INVALID',
          'Required claim definition cannot change',
        )
      definitions.set(claim.claimId, {
        ...claim,
        status: 'unresolved',
        supportingIds: [],
        refutingIds: [],
      })
    }
    state.checks = [...definitions.values()]
    this.save(runId, state)
  }

  /** Reserve a nonempty round before running authorized checks; repeated IDs reuse exact outcomes. */
  async executeRound(
    runId: string,
    raw: CheckRequest[],
    signal: AbortSignal,
  ): Promise<EvidenceObservation[]> {
    if (this.busy.has(runId))
      throw new LylflowError(
        'EVALUATION_INVALID',
        'Investigation rounds must be sequential',
      )
    if (!raw.length)
      throw new LylflowError(
        'EVALUATION_INVALID',
        'A check round requires an actual request',
      )
    const requests = raw.map((request) => CheckRequest.parse(request))
    if (
      new Set(requests.map((request) => request.checkId)).size !==
      requests.length
    )
      throw new LylflowError(
        'EVALUATION_INVALID',
        'Check IDs must be unique within a round',
      )
    this.busy.add(runId)
    try {
      signal.throwIfAborted()
      const state = this.state(runId)
      const context = this.context(runId)
      if (state.stopReason)
        throw new LylflowError(
          'EVALUATION_INCONCLUSIVE',
          'Investigation has already stopped: ' + state.stopReason,
        )
      const prior = this.allChecks(runId)
      const fresh = requests.filter((request) => {
        const check = prior.find(
          (item) => item.request.checkId === request.checkId,
        )
        if (check && stableDigest(check.request) !== stableDigest(request))
          throw new LylflowError(
            'EVALUATION_INVALID',
            'A check ID cannot be reused with different arguments',
          )
        if (check && check.state !== 'finished')
          throw new LylflowError(
            'EVALUATION_INCONCLUSIVE',
            'An interrupted check has an unknown outcome; use a new check ID',
          )
        return !check
      })
      const verifications = fresh.filter(
        (request) => request.kind === 'run_verification',
      ).length
      if (fresh.length) {
        this.store.transaction(() => {
          const shared = this.store.budget(
            context.repoId,
            context.input.candidate.candidateId,
            state.policyDigest,
          )
          if (shared) state.usage = shared
          if (
            state.usage.calls + fresh.length > this.policy.maxToolCalls ||
            state.usage.rounds + 1 > this.policy.maxCheckRounds ||
            state.usage.verificationRuns + verifications >
              this.policy.maxVerificationRuns ||
            state.usage.evidenceBytes >= this.policy.activeEvidenceBytes ||
            state.usage.elapsedMs >= this.policy.timeoutMs
          ) {
            state.status = 'inconclusive'
            state.stopReason = 'budget_exhausted'
            this.save(runId, state)
            return
          }
          state.usage.calls += fresh.length
          state.usage.rounds++
          state.usage.verificationRuns += verifications
          state.status = 'checking'
          this.save(runId, state)
          for (const request of fresh)
            this.store.saveCheck(context.repoId, {
              runId,
              request,
              round: state.usage.rounds,
              state: 'started',
              ...(request.kind === 'run_verification' &&
              this.tools.verificationHandle
                ? { verificationHandle: this.tools.verificationHandle(request) }
                : {}),
            })
        })
        if (state.stopReason)
          throw new LylflowError(
            'EVALUATION_INCONCLUSIVE',
            'Investigation stopped: ' + state.stopReason,
          )
      }
      const result = []
      for (const request of requests) {
        signal.throwIfAborted()
        if (
          state.checks.length &&
          !state.checks.some((claim) => claim.claimId === request.claimId)
        )
          throw new LylflowError(
            'EVALUATION_INVALID',
            'Check references an unknown claim',
          )
        const cached = this.observations(runId).find(
          (item) => item.checkId === request.checkId,
        )
        if (cached) {
          result.push(cached)
          continue
        }
        const observation = await this.tools.execute(request, signal)
        signal.throwIfAborted()
        if (
          observation.checkId !== request.checkId ||
          observation.repoId !== context.repoId ||
          observation.kind !== request.kind
        )
          throw new LylflowError(
            'EVALUATION_INVALID',
            'Evidence reader returned a mismatched observation',
          )
        const size = Buffer.byteLength(JSON.stringify(observation))
        const latest = this.state(runId)
        if (
          size > this.policy.toolResultBytes ||
          latest.usage.evidenceBytes + size > this.policy.activeEvidenceBytes
        )
          return this.stop(runId, 'budget_exhausted')
        latest.usage.evidenceBytes += size
        latest.evidenceIds.push(observation.evidenceId)
        this.store.transaction(() => {
          this.store.appendObservation(context.repoId, runId, observation)
          const started = this.allChecks(runId).find(
            (check) => check.request.checkId === request.checkId,
          )
          this.store.saveCheck(context.repoId, {
            runId,
            request,
            round: state.usage.rounds,
            state: 'finished',
            evidenceId: observation.evidenceId,
            ...(started?.verificationHandle
              ? { verificationHandle: started.verificationHandle }
              : {}),
          })
          this.save(runId, latest)
        })
        result.push(observation)
      }
      return result
    } finally {
      this.busy.delete(runId)
    }
  }

  /** Return bounded persisted observations without embedding them in reports. */
  observations(runId: string): EvidenceObservation[] {
    const repoId = this.context(runId).repoId
    const all: EvidenceObservation[] = []
    let cursor = ''
    do {
      const page = this.store.observations(repoId, runId, cursor, 1000)
      all.push(...page.items)
      cursor = page.nextCursor ?? ''
    } while (cursor)
    return all
  }

  /** Finalize only a model assessment supported by at least one complete active observation. */
  finish(runId: string, assessment: JudgeAssessment): InvestigationState {
    const state = this.state(runId)
    if (state.stopReason && state.status !== 'sufficient')
      throw new LylflowError(
        'EVALUATION_INCONCLUSIVE',
        'Investigation has stopped: ' + state.stopReason,
      )
    const observations = this.observations(runId)
    const valid = new Set(
      observations
        .filter((item) => item.status === 'available' && item.complete)
        .map((item) => item.evidenceId),
    )
    const refuting = new Set(
      observations
        .filter(
          (item) =>
            item.status === 'available' &&
            item.complete &&
            item.kind !== 'search_wiki',
        )
        .map((item) => item.evidenceId),
    )
    if (!valid.size) return this.stop(runId, 'evidence_unavailable')
    const definitions = new Map(
      state.checks.map((claim) => [claim.claimId, claim]),
    )
    const contentClaim = (claim: ClaimCheck) =>
      claim.dimensions.some((key) =>
        [
          'resultQuality',
          'sourceCredibility',
          'completeness',
          'consistency',
        ].includes(key),
      )
    for (const claim of assessment.checks) {
      const previous = definitions.get(claim.claimId)
      if (
        previous?.required &&
        (claim.text !== previous.text ||
          !claim.required ||
          previous.dimensions.some((key) => !claim.dimensions.includes(key)))
      )
        throw new LylflowError(
          'EVALUATION_INVALID',
          'Required claim definition changed in the assessment',
        )
      if (
        [...claim.supportingIds, ...claim.refutingIds].some(
          (id) => !valid.has(id),
        )
      )
        throw new LylflowError(
          'EVALUATION_INVALID',
          'Claim cites unverified evidence',
        )
      if (
        (claim.status === 'supported' && !claim.supportingIds.length) ||
        (claim.status === 'refuted' && !claim.refutingIds.length)
      )
        throw new LylflowError(
          'EVALUATION_INVALID',
          'Resolved claim requires verified evidence',
        )
      definitions.set(claim.claimId, claim)
    }
    state.checks = [...definitions.values()]
    const refuted =
      state.checks.some(
        (claim) =>
          claim.required &&
          contentClaim(claim) &&
          claim.status === 'refuted' &&
          claim.refutingIds.some((id) => refuting.has(id)),
      ) ||
      (
        [
          'resultQuality',
          'sourceCredibility',
          'completeness',
          'consistency',
        ] as const
      ).some((key) => {
        const dimension = assessment.dimensions[key]
        return (
          dimension.status === 'scored' &&
          dimension.score < this.policy.thresholds[key] &&
          dimension.evidenceIds.some((id) => refuting.has(id))
        )
      }) ||
      assessment.findings.some(
        (finding) =>
          finding.code !== 'observation' &&
          finding.evidenceIds.some((id) => refuting.has(id)),
      )
    const input = this.context(runId).input
    const missingRead =
      input.sources.some(
        (source) =>
          !observations.some(
            (item) =>
              item.kind === 'read_source' &&
              item.locator === source.ref.locator &&
              item.status === 'available' &&
              item.complete,
          ),
      ) ||
      (input.requiredChecks.some((claim) => claim.claimId === 'rules') &&
        !observations.some(
          (item) =>
            item.kind === 'read_source' &&
            item.locator === 'project-rules:' + input.candidate.repoId &&
            item.status === 'available' &&
            item.complete,
        )) ||
      (input.previous !== null &&
        input.requiredChecks.some((claim) => claim.claimId === 'comparison') &&
        !observations.some(
          (item) =>
            item.kind === 'read_wiki' &&
            item.locator === input.previous!.pageId &&
            item.status === 'available' &&
            item.complete,
        )) ||
      (input.requiredChecks.some((claim) => claim.claimId === 'comparison') &&
        !observations.some(
          (item) =>
            item.kind === 'search_wiki' &&
            item.status === 'available' &&
            item.complete &&
            item.comparisonScope?.complete &&
            (item.comparisonScope.emptyProject ||
              item.comparisonScope.pageIds.length > 0 ||
              observations.some(
                (comparison) =>
                  comparison.kind === 'read_wiki' &&
                  comparison.status === 'available' &&
                  comparison.complete,
              )),
        ))
    if (
      !refuted &&
      (missingRead ||
        state.checks.some(
          (claim) =>
            claim.required &&
            contentClaim(claim) &&
            claim.status !== 'supported',
        ))
    ) {
      this.save(runId, state)
      return this.stop(runId, 'evidence_unavailable')
    }
    state.status = 'sufficient'
    state.stopReason = refuted ? 'quality_refuted' : 'evidence_sufficient'
    state.investigationDigest = stableDigest({
      requestFingerprint: state.requestFingerprint,
      checks: state.checks,
      observations,
      stopReason: state.stopReason,
    })
    this.save(runId, state)
    return this.state(runId)
  }

  /** Persist failures without converting missing evidence into quality rejection. */
  fail(runId: string, reason: InvestigationStopReason): void {
    const state = this.state(runId)
    state.status =
      reason === 'infra_error' || reason === 'cancelled'
        ? 'failed'
        : 'inconclusive'
    state.stopReason = reason
    this.save(runId, state)
  }
  private stop(runId: string, reason: InvestigationStopReason): never {
    this.fail(runId, reason)
    throw new LylflowError(
      'EVALUATION_INCONCLUSIVE',
      'Investigation stopped: ' + reason,
    )
  }
  private context(runId: string) {
    const context = this.runs.get(runId)
    if (!context)
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Investigation is not owned by this controller',
      )
    return context
  }
  private save(runId: string, state: InvestigationState): void {
    const context = this.context(runId)
    const shared = this.store.budget(
      context.repoId,
      context.input.candidate.candidateId,
      state.policyDigest,
    )
    if (shared)
      for (const key of [
        'calls',
        'rounds',
        'evidenceBytes',
        'verificationRuns',
        'elapsedMs',
      ] as const)
        state.usage[key] = Math.max(state.usage[key], shared[key])
    if (shared) {
      state.usage.inputTokens = shared.inputTokens
      state.usage.outputTokens = shared.outputTokens
    }
    state.usage.elapsedMs += Math.max(0, Date.now() - context.checkpoint)
    context.checkpoint = Date.now()
    this.store.saveInvestigation(context.repoId, state)
    this.store.saveBudget(
      context.repoId,
      context.input.candidate.candidateId,
      state.policyDigest,
      state.usage,
    )
    this.store.records.put('evaluation-checkpoints:' + context.repoId, runId, {
      ownerId,
      at: context.checkpoint,
    })
    this.store.records.put(
      'evaluation-task-investigations:' + context.repoId,
      context.input.candidate.taskId,
      {
        candidateId: context.input.candidate.candidateId,
        runId,
        status: state.status,
        usage: state.usage,
        ...(state.stopReason ? { stopReason: state.stopReason } : {}),
      },
    )
  }
  private allChecks(runId: string) {
    const repoId = this.context(runId).repoId
    const all = []
    let cursor = ''
    do {
      const page = this.store.checks(repoId, runId, cursor, 1000)
      all.push(...page.items)
      cursor = page.nextCursor ?? ''
    } while (cursor)
    return all
  }
}
