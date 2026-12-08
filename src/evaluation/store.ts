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
  saveInput(reportId: string, input: EvaluationInput): void {
    this.writeChunked(
      'evaluation-inputs:' + input.candidate.repoId,
      reportId,
      EvaluationInputSchema.parse(input),
    )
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
  /** Rejection retains the report and audit identity, removing only candidate evidence copies. */
  rejectCandidate(report: EvaluationReport): void {
    if (report.decision.kind !== 'rejected')
      throw new LylflowError(
        'EVALUATION_INVALID',
        'Only rejected candidates may be finalized as rejected',
      )
    this.transaction(() => {
      this.saveReport(report)
      this.records.put(
        'evaluation-terminal:' + report.repoId,
        report.candidateId,
        { reportId: report.reportId, taskId: report.taskId },
      )
      this.deleteChunked(
        'evaluation-candidates:' + report.repoId,
        report.candidateId,
      )
      this.deleteChunked('evaluation-inputs:' + report.repoId, report.reportId)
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
