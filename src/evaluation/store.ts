/** Bounded, project-scoped evaluation records share the Host SQLite transaction. */
import { z } from 'zod'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import type { SqliteStore } from '../sqlite-store.ts'
import type { EvaluationPolicy } from './policy.ts'
import {
  CandidateSchema,
  EvaluationInputSchema,
  EvaluationReportSchema,
  InvestigationState,
  InvestigationUsage,
  EvidenceObservation,
  CheckExecution,
} from './types.ts'
import type { Candidate, EvaluationInput, EvaluationReport } from './types.ts'

const Manifest = z.object({
  version: z.literal(1),
  collection: z.string(),
  id: z.string(),
  digest: z.string(),
  chunks: z.number().int().positive(),
  bytes: z.number().int().nonnegative(),
})
const Chunk = z.object({ data: z.string() })
const CandidateInput = z.object({
  candidateId: CandidateSchema.shape.candidateId,
  taskId: z.string().min(1),
  inputId: z.string().min(1),
})

export class EvaluationStore {
  private depth = 0
  constructor(
    readonly records: SqliteStore,
    readonly policy: EvaluationPolicy,
  ) {}

  saveCandidate(candidate: Candidate): void {
    this.writeChunked(
      'evaluation-candidates:' + candidate.repoId,
      candidate.candidateId,
      CandidateSchema.parse(candidate),
    )
  }
  candidate(repoId: string, candidateId: string): Candidate | undefined {
    return this.readChunked(
      'evaluation-candidates:' + repoId,
      candidateId,
      CandidateSchema,
    )
  }
  /** Save an input and its candidate-owned alias for terminal rejection cleanup.
   * @param inputId Investigation run or finalized report identity.
   * @param input Complete candidate and evidence retained until its quality decision.
   */
  saveInput(inputId: string, input: EvaluationInput): void {
    const parsed = EvaluationInputSchema.parse(input)
    this.transaction(() => {
      this.writeChunked(
        'evaluation-inputs:' + parsed.candidate.repoId,
        inputId,
        parsed,
      )
      this.records.put(
        'evaluation-candidate-inputs:' +
          parsed.candidate.repoId +
          ':' +
          digest(parsed.candidate.candidateId),
        inputId,
        CandidateInput.parse({
          candidateId: parsed.candidate.candidateId,
          taskId: parsed.candidate.taskId,
          inputId,
        }),
      )
    })
  }
  input(repoId: string, reportId: string): EvaluationInput | undefined {
    return this.readChunked(
      'evaluation-inputs:' + repoId,
      reportId,
      EvaluationInputSchema,
    )
  }
  saveReport(report: EvaluationReport): void {
    const parsed = EvaluationReportSchema.parse(report)
    if (Buffer.byteLength(JSON.stringify(parsed)) > this.policy.reportBytes)
      throw new LylflowError(
        'EVALUATION_REPORT_LIMIT',
        'Evaluation report exceeds its byte budget',
      )
    const existing = this.report(report.repoId, report.reportId)
    if (existing && JSON.stringify(existing) !== JSON.stringify(parsed))
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'A finalized evaluation report cannot change',
      )
    this.writeChunked(
      'evaluation-reports:' + report.repoId,
      report.reportId,
      parsed,
    )
  }
  report(repoId: string, reportId: string): EvaluationReport | undefined {
    return this.readChunked(
      'evaluation-reports:' + repoId,
      reportId,
      EvaluationReportSchema,
    )
  }
  /** Save a project-scoped investigation without clearing cumulative retry usage. */
  saveInvestigation(repoId: string, state: InvestigationState): void {
    const parsed = InvestigationState.parse(state)
    const current = this.investigation(repoId, parsed.runId)
    if (
      current &&
      (current.requestFingerprint !== parsed.requestFingerprint ||
        current.policyDigest !== parsed.policyDigest)
    )
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Investigation identity cannot change',
      )
    this.writeChunked(
      'evaluation-investigations:' + repoId,
      parsed.runId,
      parsed,
    )
  }
  investigation(repoId: string, runId: string): InvestigationState | undefined {
    return this.readChunked(
      'evaluation-investigations:' + repoId,
      runId,
      InvestigationState,
    )
  }
  /** Save each Host observation once by check identity, detecting conflicting retries. */
  appendObservation(
    repoId: string,
    runId: string,
    observation: EvidenceObservation,
  ): void {
    const parsed = EvidenceObservation.parse(observation)
    if (parsed.repoId !== repoId || !this.investigation(repoId, runId))
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Observation project or investigation differs',
      )
    const collection = 'evaluation-observations:' + repoId + ':' + runId
    const existing = this.readChunked(
      collection,
      parsed.checkId,
      EvidenceObservation,
    )
    if (existing && JSON.stringify(existing) !== JSON.stringify(parsed))
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'A recorded observation cannot change',
      )
    if (!existing) this.writeChunked(collection, parsed.checkId, parsed)
  }
  observations(
    repoId: string,
    runId: string,
    cursor: string,
    limit: number,
  ): { items: EvidenceObservation[]; nextCursor?: string } {
    return this.chunkedPage(
      'evaluation-observations:' + repoId + ':' + runId,
      cursor,
      limit,
      EvidenceObservation,
    )
  }
  /** Persist started reservations before execution and retain unknown interrupted calls. */
  saveCheck(repoId: string, check: CheckExecution): void {
    const parsed = CheckExecution.parse(check)
    if (!this.investigation(repoId, parsed.runId))
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Check investigation is missing',
      )
    const collection = 'evaluation-checks:' + repoId + ':' + parsed.runId
    const current = this.readChunked(
      collection,
      parsed.request.checkId,
      CheckExecution,
    )
    if (
      current &&
      (JSON.stringify(current.request) !== JSON.stringify(parsed.request) ||
        current.round !== parsed.round ||
        (current.state !== 'started' &&
          JSON.stringify(current) !== JSON.stringify(parsed)))
    )
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Check identity or finished outcome cannot change',
      )
    this.writeChunked(collection, parsed.request.checkId, parsed)
  }
  checks(
    repoId: string,
    runId: string,
    cursor: string,
    limit: number,
  ): { items: CheckExecution[]; nextCursor?: string } {
    return this.chunkedPage(
      'evaluation-checks:' + repoId + ':' + runId,
      cursor,
      limit,
      CheckExecution,
    )
  }
  /** Return shared usage for all runs of this candidate under this policy. */
  budget(
    repoId: string,
    candidateId: string,
    policyDigest: string,
  ): InvestigationUsage | undefined {
    return this.records.get(
      'evaluation-budgets:' + repoId,
      digest(JSON.stringify([candidateId, policyDigest])),
      InvestigationUsage,
    )
  }
  /** Usage is monotonic; a new run cannot reset already reserved calls or bytes. */
  saveBudget(
    repoId: string,
    candidateId: string,
    policyDigest: string,
    usage: InvestigationUsage,
  ): void {
    const parsed = InvestigationUsage.parse(usage)
    const current = this.budget(repoId, candidateId, policyDigest)
    if (
      current &&
      (
        [
          'calls',
          'rounds',
          'evidenceBytes',
          'verificationRuns',
          'elapsedMs',
        ] as const
      ).some((key) => parsed[key] < current[key])
    )
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Investigation budget cannot decrease',
      )
    for (const key of ['inputTokens', 'outputTokens'] as const)
      if (
        current?.[key] !== null &&
        current?.[key] !== undefined &&
        parsed[key] !== null &&
        parsed[key] < current[key]
      )
        throw new LylflowError(
          'EVALUATION_STORAGE',
          'Investigation token usage cannot decrease',
        )
    this.records.put(
      'evaluation-budgets:' + repoId,
      digest(JSON.stringify([candidateId, policyDigest])),
      parsed,
    )
  }
  private chunkedPage<T>(
    collection: string,
    cursor: string,
    limit: number,
    schema: z.ZodType<T>,
  ): { items: T[]; nextCursor?: string } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new LylflowError('LIMIT', 'Invalid investigation page limit')
    const rows = this.records.page(
      collection,
      cursor,
      limit + 1,
      this.records.maxRecordBytes * (limit + 1),
    )
    const items: T[] = []
    let bytes = 0
    let last: string | undefined
    for (const row of rows.slice(0, limit)) {
      const value = this.readChunked(collection, row.id, schema)
      if (value === undefined)
        throw new LylflowError(
          'EVALUATION_STORAGE',
          'Investigation page record disappeared',
        )
      const size = Buffer.byteLength(JSON.stringify(value))
      if (items.length && bytes + size > this.policy.toolResultBytes) break
      if (size > this.policy.toolResultBytes)
        throw new LylflowError(
          'EVALUATION_INPUT_LIMIT',
          'Investigation record exceeds page byte budget',
        )
      items.push(value)
      bytes += size
      last = row.id
    }
    return {
      items,
      ...(last !== undefined && rows.length > items.length
        ? { nextCursor: last }
        : {}),
    }
  }
  /** Rejection retains the report and audit identity, removing only candidate evidence copies. */
  rejectCandidate(report: EvaluationReport): void {
    if (report.decision.kind !== 'rejected')
      throw new LylflowError(
        'EVALUATION_INVALID',
        'Only rejected candidates may be finalized as rejected',
      )
    this.transaction(() => {
      this.saveReport(report)
      this.indexLegacyInputs(report.repoId)
      this.records.put(
        'evaluation-terminal:' + report.repoId,
        report.candidateId,
        { reportId: report.reportId, taskId: report.taskId },
      )
      this.deleteChunked(
        'evaluation-candidates:' + report.repoId,
        report.candidateId,
      )
      const inputs =
        'evaluation-candidate-inputs:' +
        report.repoId +
        ':' +
        digest(report.candidateId)
      let cursor = ''
      for (;;) {
        const rows = this.records.page(
          inputs,
          cursor,
          32,
          this.records.maxRecordBytes,
        )
        if (!rows.length) break
        for (const row of rows) {
          const owner = CandidateInput.parse(row.value)
          if (
            owner.inputId !== row.id ||
            owner.candidateId !== report.candidateId ||
            owner.taskId !== report.taskId
          )
            throw new LylflowError(
              'EVALUATION_STORAGE',
              'Candidate input ownership differs from its rejection report',
            )
          this.deleteChunked(
            'evaluation-inputs:' + report.repoId,
            owner.inputId,
          )
          this.records.delete(inputs, row.id)
          cursor = row.id
        }
      }
      this.deleteChunked('evaluation-inputs:' + report.repoId, report.reportId)
      if (report.schemaVersion === 2)
        this.deleteChunked('evaluation-inputs:' + report.repoId, report.runId)
      this.deleteChunked(
        'evaluation-frozen-inputs:' + report.repoId,
        report.candidateId,
      )
      this.deleteChunked(
        'evaluation-resolution-inputs:' + report.repoId,
        report.candidateId,
      )
    })
  }

  private indexLegacyInputs(repoId: string): void {
    if (this.records.get('evaluation-input-indexes', repoId, z.literal(1)))
      return
    const collection = 'evaluation-inputs:' + repoId
    let cursor = ''
    for (;;) {
      const rows = this.records.page(
        collection,
        cursor,
        32,
        this.records.maxRecordBytes * 32,
      )
      if (!rows.length) break
      for (const row of rows) {
        const input = this.readChunked(
          collection,
          row.id,
          EvaluationInputSchema,
        )
        if (!input || input.candidate.repoId !== repoId)
          throw new LylflowError(
            'EVALUATION_STORAGE',
            'Legacy input project differs from its collection',
          )
        this.records.put(
          'evaluation-candidate-inputs:' +
            repoId +
            ':' +
            digest(input.candidate.candidateId),
          row.id,
          {
            candidateId: input.candidate.candidateId,
            taskId: input.candidate.taskId,
            inputId: row.id,
          },
        )
        cursor = row.id
      }
    }
    this.records.put('evaluation-input-indexes', repoId, 1)
  }

  /** Nested evaluation operations commit atomically with their outer operation. */
  transaction<T>(fn: () => T): T {
    if (this.depth) return fn()
    return this.records.transaction(() => {
      this.depth++
      try {
        return fn()
      } finally {
        this.depth--
      }
    })
  }

  private chunkCollection(collection: string): string {
    const repo = /^evaluation-[a-z-]+:(\d+)(?::|$)/.exec(collection)?.[1]
    if (!repo)
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Invalid evaluation collection',
      )
    return 'evaluation-chunks:' + repo
  }
  private chunkId(
    collection: string,
    id: string,
    hash: string,
    index: number,
  ): string {
    return (
      digest(JSON.stringify([collection, id, hash])) +
      ':' +
      String(index).padStart(8, '0')
    )
  }

  /** Persist UTF-8 JSON as base64 chunks smaller than the configured record ceiling. */
  writeChunked(collection: string, id: string, value: unknown): void {
    const bytes = Buffer.from(JSON.stringify(value), 'utf8')
    if (
      bytes.length >
      Math.max(
        this.policy.traceBytes,
        this.policy.inputBytes,
        this.policy.reportBytes,
      ) *
        2
    )
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Evaluation evidence exceeds its byte budget',
      )
    const hash = digest(bytes.toString('utf8'))
    const ceiling = Math.floor(((this.records.maxRecordBytes - 128) * 3) / 4)
    if (ceiling < 1)
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Record budget cannot hold evaluation chunks',
      )
    const count = Math.max(1, Math.ceil(bytes.length / ceiling))
    const target = this.chunkCollection(collection)
    this.transaction(() => {
      this.deleteChunked(collection, id)
      for (let index = 0; index < count; index++)
        this.records.put(target, this.chunkId(collection, id, hash, index), {
          data: bytes
            .subarray(index * ceiling, (index + 1) * ceiling)
            .toString('base64'),
        })
      this.records.put(collection, id, {
        version: 1,
        collection,
        id,
        digest: hash,
        chunks: count,
        bytes: bytes.length,
      })
    })
  }

  /** Return verified complete evidence; missing chunks are an infrastructure failure. */
  readChunked<T>(
    collection: string,
    id: string,
    schema: z.ZodType<T>,
  ): T | undefined {
    const manifest = this.records.get(collection, id, Manifest)
    if (!manifest) return undefined
    if (
      manifest.collection !== collection ||
      manifest.id !== id ||
      manifest.bytes >
        Math.max(
          this.policy.traceBytes,
          this.policy.inputBytes,
          this.policy.reportBytes,
        ) *
          2 ||
      manifest.chunks > manifest.bytes + 1
    )
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Evaluation evidence manifest is invalid',
      )
    const chunks: Buffer[] = []
    let bytes = 0
    for (let index = 0; index < manifest.chunks; index++) {
      const chunk = this.records.get(
        this.chunkCollection(collection),
        this.chunkId(collection, id, manifest.digest, index),
        Chunk,
      )
      if (!chunk)
        throw new LylflowError(
          'EVALUATION_STORAGE',
          'Evaluation evidence chunk is missing',
        )
      const content = Buffer.from(chunk.data, 'base64')
      bytes += content.length
      if (bytes > manifest.bytes)
        throw new LylflowError(
          'EVALUATION_STORAGE',
          'Evaluation evidence exceeds its manifest',
        )
      chunks.push(content)
    }
    const json = Buffer.concat(chunks).toString('utf8')
    if (bytes !== manifest.bytes || digest(json) !== manifest.digest)
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Evaluation evidence digest does not match',
      )
    return schema.parse(JSON.parse(json))
  }

  /** Remove only chunks owned by the exact manifest, preserving other tasks and raw sources. */
  deleteChunked(collection: string, id: string): void {
    const manifest = this.records.get(collection, id, Manifest)
    if (!manifest) return
    if (manifest.collection !== collection || manifest.id !== id)
      throw new LylflowError(
        'EVALUATION_STORAGE',
        'Evaluation evidence ownership differs',
      )
    for (let index = 0; index < manifest.chunks; index++)
      this.records.delete(
        this.chunkCollection(collection),
        this.chunkId(collection, id, manifest.digest, index),
      )
    this.records.delete(collection, id)
  }
}
