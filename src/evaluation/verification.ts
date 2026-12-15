/** Deployment-approved checks run only in Host-owned temporary fixed-commit checkouts. */
import type { Config } from '../config.ts'
import type { CommandPort } from '../verify.ts'
import { verifyCandidate, profileDigest } from '../verify.ts'
import { LylflowError } from '../error.ts'
import { stableDigest } from './rules.ts'
import { z } from 'zod'
import type { EvaluationStore } from './store.ts'

/** Durable Host ownership of one isolated check, including checkouts whose process state is unknown. */
export const VerificationJob = z.object({
  operationId: z.string(),
  owner: z.string(),
  profile: z.string(),
  commit: z.string(),
  version: z.string(),
  state: z.enum(['started', 'settled', 'quarantined']),
  startedAt: z.iso.datetime(),
  checkout: z.string().optional(),
  settledAt: z.iso.datetime().optional(),
  errorCode: z.string().optional(),
})
export type VerificationJob = z.infer<typeof VerificationJob>

/** Read the project-scoped quarantine record without starting or deleting a process.
 * @param store Evaluation persistence that owns the job.
 * @param repoId Owning project identity.
 * @param operationId Host-generated verification handle stored on the check execution.
 * @returns Durable execution ownership, or undefined when no such operation exists.
 */
export function verificationJob(
  store: EvaluationStore,
  repoId: string,
  operationId: string,
): VerificationJob | undefined {
  return store.readChunked(
    'evaluation-verification-jobs:' + repoId,
    operationId,
    VerificationJob,
  )
}

/** Host inputs for an isolated verification; none are accepted from Judge arguments. */
export interface VerificationContext {
  config: Config
  repoId: string
  commit: string
  environment?: () => string
  lifecycle?: { store: EvaluationStore; owner: string; operationId: string }
}

function resolveProfile(context: VerificationContext, name: string) {
  const repo = context.config.repositories.find(
    (r) => r.repoId === context.repoId,
  )
  const profile = repo?.verificationProfiles[name]
  if (!repo || !profile || !/^[a-f0-9]{40,64}$/.test(context.commit))
    throw new LylflowError(
      'EVALUATION_HANDLE_DENIED',
      'Verification requires a configured profile and fixed commit',
    )
  return { repo, profile }
}

/** Identify all configured commands and the current Host execution environment.
 * @param context Deployment configuration, project, fixed commit and optional Host environment identity.
 * @param name Registered verification profile name.
 * @returns Digest invalidated by command, runtime, environment or commit changes.
 */
export function verificationIdentity(
  context: VerificationContext,
  name: string,
): string {
  const { repo, profile } = resolveProfile(context, name)
  return stableDigest({
    commit: context.commit,
    repoId: context.repoId,
    repository: repo.localPath,
    enabled: context.config.evaluation.verificationEnabled,
    profile: profileDigest(profile),
    environment:
      context.environment?.() ??
      stableDigest({
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        executable: process.execPath,
        variables: Object.fromEntries(
          Object.entries(process.env)
            .flatMap(([key, value]) =>
              value === undefined ? [] : [[key, value]],
            )
            .sort(([a], [b]) => a!.localeCompare(b!)),
        ),
      }),
  })
}

/** Execute a preconfigured profile through the existing managed subprocess and cleanup owner.
 * @param context Host-only project, configuration, fixed commit and managed command executor.
 * @param name Registered profile selected by its authorization handle.
 * @param signal Cancels execution; checkout removal waits for process settlement.
 * @returns Fixed-version check facts; failed assertions remain evidence rather than infrastructure success.
 */
export async function runEvidenceVerification(
  context: VerificationContext & { port: CommandPort },
  name: string,
  signal: AbortSignal,
): Promise<{ body: string; version: string; complete: boolean }> {
  signal.throwIfAborted()
  if (!context.config.evaluation.verificationEnabled)
    throw new LylflowError(
      'EVALUATION_VERIFICATION_DISABLED',
      'Isolated verification is disabled',
    )
  const { repo, profile } = resolveProfile(context, name)
  const version = verificationIdentity(context, name)
  const lifecycle = context.lifecycle
  let job: VerificationJob | undefined
  if (lifecycle) {
    lifecycle.store.transaction(() => {
      const active = lifecycle.store.records.get(
        'evaluation-verification-active:' + context.repoId,
        lifecycle.owner,
        z.object({ operationId: z.string() }),
      )
      if (active) {
        const previous = verificationJob(
          lifecycle.store,
          context.repoId,
          active.operationId,
        )
        if (!previous || previous.state !== 'settled')
          throw new LylflowError(
            'EVALUATION_VERIFICATION_QUARANTINED',
            'Previous verification requires confirmed process termination: ' +
              active.operationId,
          )
      }
      job = {
        operationId: lifecycle.operationId,
        owner: lifecycle.owner,
        profile: name,
        commit: context.commit,
        version,
        state: 'started',
        startedAt: new Date().toISOString(),
      }
      lifecycle.store.writeChunked(
        'evaluation-verification-jobs:' + context.repoId,
        lifecycle.operationId,
        job,
      )
      lifecycle.store.records.put(
        'evaluation-verification-active:' + context.repoId,
        lifecycle.owner,
        { operationId: lifecycle.operationId },
      )
    })
  }
  let truncated = false
  const tracked: CommandPort = {
    async run(...args) {
      if (lifecycle && job && job.checkout === undefined) {
        job.checkout = args[1]
        lifecycle.store.writeChunked(
          'evaluation-verification-jobs:' + context.repoId,
          lifecycle.operationId,
          job,
        )
      }
      const result = await context.port.run(...args)
      truncated ||= result.lossy === true
      return result
    },
  }
  let retained = false
  try {
    const result = await verifyCandidate(
      tracked,
      repo.localPath,
      context.commit,
      profile,
      signal,
    )
    signal.throwIfAborted()
    if (verificationIdentity(context, name) !== version)
      throw new LylflowError(
        'EVALUATION_VERIFICATION_CHANGED',
        'Verification configuration or environment changed during execution',
      )
    return {
      version,
      complete: !truncated,
      body: JSON.stringify({
        commit: context.commit,
        profile: name,
        profileDigest: profileDigest(profile),
        environment: version,
        status: result.kind === 'advance' ? 'passed' : 'failed',
        outputTruncated: truncated,
        ...(result.kind === 'advance'
          ? { checks: result.evidence.verification }
          : { diagnostic: result.error }),
      }),
    }
  } catch (error) {
    retained =
      error instanceof LylflowError && error.code === 'LYLFLOW_PROCESS_RETAINED'
    if (job)
      job.errorCode =
        error instanceof LylflowError
          ? error.code
          : 'LYLFLOW_EVALUATION_VERIFICATION_FAILED'
    throw error
  } finally {
    const finalJob = job
    if (lifecycle && finalJob)
      lifecycle.store.transaction(() => {
        finalJob.state = retained ? 'quarantined' : 'settled'
        finalJob.settledAt = new Date().toISOString()
        lifecycle.store.writeChunked(
          'evaluation-verification-jobs:' + context.repoId,
          lifecycle.operationId,
          finalJob,
        )
        if (!retained) {
          const active = lifecycle.store.records.get(
            'evaluation-verification-active:' + context.repoId,
            lifecycle.owner,
            z.object({ operationId: z.string() }),
          )
          if (active?.operationId === lifecycle.operationId)
            lifecycle.store.records.delete(
              'evaluation-verification-active:' + context.repoId,
              lifecycle.owner,
            )
        }
      })
  }
}
