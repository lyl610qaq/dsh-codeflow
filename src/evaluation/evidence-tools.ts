/** Read-only evidence grants bind every observation to one candidate, task and fixed baseline. */
import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { Config } from '../config.ts'
import type { Task } from '../store.ts'
import type { Wiki } from '../wiki/provider.ts'
import type { WikiIndex } from '../wiki/vector-index.ts'
import type { CommandPort } from '../verify.ts'
import { profileDigest } from '../verify.ts'
import { Git } from '../git.ts'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import { SourcePath } from '../wiki/source-manifest.ts'
import { resolveProjectPath } from '../wiki/layout.ts'
import { projectRules } from '../wiki/project.ts'
import { stableDigest } from './rules.ts'
import { CheckRequest, EvidenceHandle, EvidenceObservation } from './types.ts'
import type { EvaluationInput, SourceRef } from './types.ts'
import type { EvaluationStore } from './store.ts'
import { readToolTraces } from './trace.ts'
import { listRetrievals } from './retrieval.ts'
import {
  runEvidenceVerification,
  verificationIdentity,
} from './verification.ts'

/** Host-owned readers and managed execution; Judge requests cannot replace these dependencies. */
export interface EvidenceToolsContext {
  task: Pick<Task, 'id' | 'target'>
  config: Config
  wiki: Wiki
  index: WikiIndex
  store: EvaluationStore
  readSource(ref: SourceRef, signal: AbortSignal): Promise<string>
  commandPort?: CommandPort
  verificationEnvironment?: () => string
}

const Grant = EvidenceHandle.extend({
  owner: z.string(),
  resource: z.enum([
    'source',
    'rules',
    'directory',
    'file',
    'wiki',
    'search',
    'trace',
    'retrieval',
    'verification',
  ]),
  offset: z.number().int().nonnegative().default(0),
  parent: z.string().optional(),
  contentKey: z.string().optional(),
})
type Grant = z.infer<typeof Grant>
const Receipt = z.object({
  owner: z.string(),
  grant: Grant,
  rawDigest: z.string(),
  version: z.string(),
  observationDigest: z.string(),
})
type Receipt = z.infer<typeof Receipt>
const Content = z.object({
  owner: z.string(),
  body: z.string(),
  version: z.string(),
  complete: z.boolean(),
  rawDigest: z.string(),
  comparisonScope: EvidenceObservation.shape.comparisonScope,
})

function owner(input: EvaluationInput): string {
  return stableDigest([
    input.candidate.repoId,
    input.candidate.taskId,
    input.candidate.candidateId,
    input.attemptId,
    input.baselineSha,
  ])
}
function grant(
  input: EvaluationInput,
  resource: Grant['resource'],
  kind: CheckRequest['kind'],
  locator: string,
  version: string,
  expectedDigest?: string,
): Grant {
  const fields = {
    repoId: input.candidate.repoId,
    taskId: input.candidate.taskId,
    attemptId: input.attemptId,
    owner: owner(input),
    resource,
    kind,
    locator,
    version,
    complete: true,
    offset: 0,
    ...(expectedDigest ? { digest: expectedDigest } : {}),
  }
  return {
    ...fields,
    handle: 'evidence-handle:' + digest(JSON.stringify(fields)),
  }
}
function initialGrants(input: EvaluationInput, config: Config): Grant[] {
  const grants: Grant[] = []
  for (const { ref } of input.sources)
    grants.push(
      grant(
        input,
        'source',
        'read_source',
        ref.locator,
        ref.digest,
        ref.digest,
      ),
    )
  grants.push(
    grant(
      input,
      'rules',
      'read_source',
      'project-rules:' + input.candidate.repoId,
      input.rules.digest,
      input.rules.digest,
    ),
  )
  for (const page of [input.previous, ...input.related])
    if (page)
      grants.push(
        grant(
          input,
          'wiki',
          'read_wiki',
          page.pageId,
          page.digest + ':' + page.generation,
          page.digest,
        ),
      )
  grants.push(
    grant(
      input,
      'search',
      'search_wiki',
      'projects/repo-' + input.candidate.repoId,
      'current',
    ),
  )
  if (input.toolTraceIds.length)
    grants.push(
      grant(
        input,
        'trace',
        'read_trace',
        'task-traces:' + input.candidate.taskId,
        input.evidenceDigest,
      ),
    )
  if (input.retrievalIds.length)
    grants.push(
      grant(
        input,
        'retrieval',
        'read_retrieval',
        'task-retrievals:' + input.candidate.taskId,
        input.evidenceDigest,
      ),
    )
  if (input.baselineSha && /^[a-f0-9]{40,64}$/.test(input.baselineSha)) {
    grants.push(
      grant(input, 'directory', 'read_repository', '/', input.baselineSha),
    )
    if (config.evaluation.verificationEnabled) {
      const repo = config.repositories.find(
        (r) => r.repoId === input.candidate.repoId,
      )
      for (const name of Object.keys(repo?.verificationProfiles ?? {}))
        grants.push(
          grant(
            input,
            'verification',
            'run_verification',
            name,
            stableDigest({
              commit: input.baselineSha,
              profile: profileDigest(repo!.verificationProfiles[name]!),
            }),
          ),
        )
    }
  }
  return grants
}

/** Describe stable grants derived solely from Host-owned input and deployment configuration.
 * @param input Fixed candidate, project, task and evidence references.
 * @param config Deployment-registered repositories and verification profiles.
 * @returns Public handles; private read permissions are reconstructed independently when executing.
 */
export function createEvidenceHandles(
  input: EvaluationInput,
  config: Config,
): EvidenceHandle[] {
  return initialGrants(input, config).map((value) =>
    EvidenceHandle.parse(value),
  )
}

/** Remove credential assignments, authorization headers, private keys and URL passwords.
 * @param text Evidence or diagnostics before persistence or presentation.
 * @returns Text with recognized credential values replaced by explicit redaction markers.
 */
export function redactEvidenceText(text: string): string {
  return text
    .replace(
      /-----BEGIN (?:[A-Z ]*PRIVATE KEY)-----[\s\S]*?-----END (?:[A-Z ]*PRIVATE KEY)-----/g,
      '[redacted private key]',
    )
    .replace(
      /((?:["']?(?:api[_-]?key|password|passwd|secret|access[_-]?token|authorization|cookie)["']?)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi,
      '$1[redacted]',
    )
    .replace(/\bBearer\s+[\w.\-+/=]+/gi, 'Bearer [redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
}
function prefix(text: string, bytes: number): string {
  let length = 0,
    result = ''
  for (const char of text) {
    const size = Buffer.byteLength(char)
    if (length + size > bytes) break
    length += size
    result += char
  }
  return result
}

/** Host evidence executor. The controller owns call budgets and persists returned observations. */
export class EvidenceTools {
  private readonly grants = new Map<string, Grant>()
  /** Prefixes delivered by this investigation; persisted continuation grants alone do not imply coverage. */
  private readonly readPrefixes = new Map<string, number>()
  private readonly verificationOperations = new Map<string, string>()
  private readonly scope: string
  constructor(
    readonly input: EvaluationInput,
    readonly context: EvidenceToolsContext,
  ) {
    this.scope = owner(input)
    if (
      context.task.id !== input.candidate.taskId ||
      context.task.target.repoId !== input.candidate.repoId
    )
      throw new LylflowError(
        'EVALUATION_HANDLE_DENIED',
        'Evidence reader task or project differs from its input',
      )
    for (const value of initialGrants(input, context.config))
      this.grants.set(value.handle, value)
  }
  private saveGrant(value: Grant): Grant {
    this.grants.set(value.handle, value)
    this.context.store.writeChunked(
      'evaluation-evidence-grants:' + this.input.candidate.repoId,
      value.handle,
      value,
    )
    return value
  }
  private findGrant(handle: string): Grant | undefined {
    const value =
      this.grants.get(handle) ??
      this.context.store.readChunked(
        'evaluation-evidence-grants:' + this.input.candidate.repoId,
        handle,
        Grant,
      )
    return value?.owner === this.scope &&
      value.repoId === this.input.candidate.repoId &&
      value.taskId === this.input.candidate.taskId &&
      value.attemptId === this.input.attemptId
      ? value
      : undefined
  }
  private pageVersion(id: string, pageDigest: string): string {
    const metadata = this.context.store.records.get(
      'pages:' + this.input.candidate.repoId,
      id,
      z.object({ generation: z.number().default(0) }),
    )
    const generation = Math.max(
      metadata?.generation ?? 0,
      this.context.store.records.get('wiki-generations', id, z.number()) ?? 0,
    )
    return pageDigest + ':' + generation
  }
  private verificationContext() {
    return {
      config: this.context.config,
      repoId: this.input.candidate.repoId,
      commit: this.input.baselineSha ?? '',
      environment: this.context.verificationEnvironment,
    }
  }
  /** Identify the Host verification job recorded before a managed subprocess can start.
   * @param request Current controller-owned check request.
   * @returns Stable operation handle for this executor and request, including a retained prior job.
   */
  verificationHandle(request: CheckRequest): string {
    const active = this.context.store.records.get(
      'evaluation-verification-active:' + this.input.candidate.repoId,
      this.scope,
      z.object({ operationId: z.string() }),
    )
    if (active) return active.operationId
    const key = digest(JSON.stringify([request.checkId, request.handle]))
    let operation = this.verificationOperations.get(key)
    if (!operation) {
      operation = 'verification-job:' + randomUUID()
      this.verificationOperations.set(key, operation)
    }
    return operation
  }
  private git(): Git {
    const repo = this.context.config.repositories.find(
      (r) => r.repoId === this.input.candidate.repoId,
    )
    if (
      !repo ||
      !this.context.commandPort ||
      !this.input.baselineSha ||
      !/^[a-f0-9]{40,64}$/.test(this.input.baselineSha)
    )
      throw new LylflowError(
        'EVALUATION_EVIDENCE_UNAVAILABLE',
        'A fixed repository reader is unavailable',
      )
    return new Git(this.context.commandPort, repo.localPath, repo.checks)
  }
  private async collect(
    value: Grant,
    request: CheckRequest,
    signal: AbortSignal,
  ): Promise<{
    body: string
    version: string
    complete: boolean
    rawDigest?: string
    comparisonScope?: EvidenceObservation['comparisonScope']
  }> {
    if (value.contentKey) {
      const content = this.context.store.readChunked(
        'evaluation-evidence-content:' + this.input.candidate.repoId,
        value.contentKey,
        Content,
      )
      if (!content || content.owner !== this.scope)
        throw new LylflowError(
          'EVALUATION_EVIDENCE_UNAVAILABLE',
          'Captured continuation content is unavailable',
        )
      return content
    }
    switch (value.resource) {
      case 'source': {
        const ref = this.input.sources.find(
          (item) =>
            item.ref.locator === value.locator &&
            item.ref.digest === value.digest,
        )?.ref
        if (
          !ref ||
          (ref.kind === 'wiki' &&
            !ref.locator.startsWith(
              'projects/repo-' + this.input.candidate.repoId + '/',
            ))
        )
          throw new LylflowError(
            'EVALUATION_HANDLE_DENIED',
            'Source is outside the authorized project',
          )
        const body = await this.context.readSource(ref, signal)
        if (digest(body) !== ref.digest)
          throw new LylflowError(
            'EVALUATION_SOURCE_CHANGED',
            'Authorized source digest changed',
          )
        return { body, version: ref.digest, complete: true }
      }
      case 'rules': {
        const body = await projectRules(
          this.context.config.wikiRoot,
          this.input.candidate.repoId,
          this.context.config.evaluation.inputBytes,
        )
        if (digest(body) !== value.digest)
          throw new LylflowError(
            'EVALUATION_SOURCE_CHANGED',
            'Project rules changed',
          )
        return { body, version: digest(body), complete: true }
      }
      case 'wiki': {
        if (
          !value.locator.startsWith(
            'projects/repo-' + this.input.candidate.repoId + '/',
          )
        )
          throw new LylflowError(
            'EVALUATION_HANDLE_DENIED',
            'Wiki page belongs to another project',
          )
        const page = await this.context.wiki.read(value.locator, true)
        if (!page)
          throw new LylflowError(
            'EVALUATION_EVIDENCE_UNAVAILABLE',
            'Authorized Wiki page is unavailable',
          )
        const version = this.pageVersion(page.id, page.digest)
        if (value.version !== version)
          throw new LylflowError(
            'EVALUATION_SOURCE_CHANGED',
            'Authorized Wiki version changed',
          )
        return { body: page.body, version, complete: true }
      }
      case 'directory':
      case 'file': {
        const git = this.git(),
          path = value.locator === '/' ? '' : value.locator
        if (path && !SourcePath.safeParse(path).success)
          throw new LylflowError(
            'EVALUATION_HANDLE_DENIED',
            'Invalid fixed repository path',
          )
        if (value.version !== this.input.baselineSha)
          throw new LylflowError(
            'EVALUATION_HANDLE_DENIED',
            'Repository version differs from the task baseline',
          )
        if (value.resource === 'file') {
          const entry = await git.raw(
            ['ls-tree', '-z', value.version, '--', path],
            signal,
          )
          const fields =
            /^(100644|100755) blob ([a-f0-9]+)\t([^\x00]+)\x00$/.exec(entry)
          if (!fields || fields[3] !== path || fields[2] !== value.digest)
            throw new LylflowError(
              'EVALUATION_HANDLE_DENIED',
              'Only the authorized tracked regular file can be read',
            )
          return {
            body: await git.raw(['show', value.version + ':' + path], signal),
            version: value.version,
            complete: true,
          }
        }
        const listing = await git.raw(
          ['ls-tree', '-z', value.version + (path ? ':' + path : '')],
          signal,
        )
        const entries = []
        for (const raw of listing.split('\x00').filter(Boolean)) {
          const match =
            /^(040000|100644|100755) (tree|blob) ([a-f0-9]+)\t([^/\x00]+)$/.exec(
              raw,
            )
          if (!match) continue
          const childPath = (path ? path + '/' : '') + match[4]!
          if (!SourcePath.safeParse(childPath).success) continue
          const directory = match[1] === '040000'
          const child = this.saveGrant(
            grant(
              this.input,
              directory ? 'directory' : 'file',
              'read_repository',
              childPath,
              value.version,
              match[3]!,
            ),
          )
          entries.push({
            name: match[4],
            kind: directory ? 'directory' : 'file',
            handle: child.handle,
          })
        }
        return {
          body: JSON.stringify({
            entries,
            excluded:
              'Symbolic links, submodules and unsafe paths are excluded',
          }),
          version: value.version,
          complete: true,
        }
      }
      case 'search': {
        if (!request.query)
          throw new LylflowError(
            'EVALUATION_REQUEST_INVALID',
            'Wiki search requires a query',
          )
        const corpus = await this.context.index.currentCorpus(
          this.input.candidate.repoId,
          signal,
        )
        if (
          !corpus.corpusSnapshotDigest ||
          corpus.coverage.status !== 'complete'
        )
          throw new LylflowError(
            'EVALUATION_EVIDENCE_UNAVAILABLE',
            'Wiki corpus identity is unavailable',
          )
        const result = await this.context.index.searchWithSnapshot(
          this.input.candidate.repoId,
          request.query,
          signal,
          { baselineSha: this.input.baselineSha, purpose: 'investigation' },
        )
        let emptyProject = result.snapshot.ranked.length === 0
        let cursor = ''
        while (emptyProject) {
          signal.throwIfAborted()
          const page = this.context.wiki.listPage(
            this.input.candidate.repoId,
            cursor,
            this.context.config.limits.pageRows,
          )
          if (page.items.length) emptyProject = false
          if (!page.nextCursor) break
          cursor = page.nextCursor
        }
        const comparisonScope = {
          pageIds: [
            ...new Set([
              ...result.snapshot.ranked.map((page) => page.pageId),
              ...result.snapshot.injected.map((page) => page.pageId),
            ]),
          ],
          complete: result.snapshot.coverage.status === 'complete',
          emptyProject,
        }
        const after = await this.context.index.currentCorpus(
          this.input.candidate.repoId,
          signal,
        )
        if (
          after.corpusSnapshotDigest !== corpus.corpusSnapshotDigest ||
          after.coverage.status !== 'complete'
        )
          throw new LylflowError(
            'EVALUATION_SOURCE_CHANGED',
            'Wiki corpus changed during search',
          )
        const handles = []
        for (const page of result.pages) {
          if (
            !page.id.startsWith(
              'projects/repo-' + this.input.candidate.repoId + '/',
            )
          )
            throw new LylflowError(
              'EVALUATION_HANDLE_DENIED',
              'Search returned a foreign page',
            )
          handles.push(
            EvidenceHandle.parse(
              this.saveGrant(
                grant(
                  this.input,
                  'wiki',
                  'read_wiki',
                  page.id,
                  this.pageVersion(page.id, page.digest),
                  page.digest,
                ),
              ),
            ),
          )
        }
        return {
          body: JSON.stringify({
            snapshot: result.snapshot,
            handles,
            comparisonScope: {
              kind: 'ranked_index_matches',
              complete: result.snapshot.coverage.status === 'complete',
              absenceIsAuthoritative: false,
            },
          }),
          version: corpus.corpusSnapshotDigest,
          complete: result.snapshot.coverage.status === 'complete',
          comparisonScope,
        }
      }
      case 'trace': {
        const trace = readToolTraces(
          this.context.store,
          this.input.candidate.repoId,
          this.input.candidate.taskId,
        )
        const calls = trace.calls.filter((call) =>
          this.input.toolTraceIds.includes(call.id),
        )
        if (
          !calls.length ||
          calls.some(
            (call) =>
              call.scope.repoId !== this.input.candidate.repoId ||
              call.scope.taskId !== this.input.candidate.taskId,
          )
        )
          throw new LylflowError(
            'EVALUATION_EVIDENCE_UNAVAILABLE',
            'Task trace is unavailable',
          )
        const body = JSON.stringify({
          records: calls,
          coverage: trace.coverage,
        })
        return {
          body,
          version: digest(body),
          complete:
            trace.coverage.status === 'complete' &&
            calls.length === this.input.toolTraceIds.length,
        }
      }
      case 'retrieval': {
        const records = listRetrievals(
          this.context.store,
          this.input.candidate.repoId,
          this.input.candidate.taskId,
        ).filter((record) => this.input.retrievalIds.includes(record.id))
        if (!records.length)
          throw new LylflowError(
            'EVALUATION_EVIDENCE_UNAVAILABLE',
            'Task retrieval capture is unavailable',
          )
        const body = JSON.stringify({ records })
        return {
          body,
          version: digest(body),
          complete:
            records.length === this.input.retrievalIds.length &&
            records.every(
              (record) => record.snapshot.coverage.status === 'complete',
            ),
        }
      }
      case 'verification': {
        if (!this.context.commandPort)
          throw new LylflowError(
            'EVALUATION_EVIDENCE_UNAVAILABLE',
            'Managed verification executor is unavailable',
          )
        const result = await runEvidenceVerification(
          {
            ...this.verificationContext(),
            port: this.context.commandPort,
            lifecycle: {
              store: this.context.store,
              owner: this.scope,
              operationId: this.verificationHandle(request),
            },
          },
          value.locator,
          signal,
        )
        return result
      }
    }
  }
  /** Execute one authorized read; expected denial and I/O failures are unavailable observations.
   * @param request Judge proposal containing only an opaque Host grant and optional search query.
   * @param signal Cancels reading and managed verification before returning.
   * @returns A bounded, redacted Host observation with a continuation handle when necessary.
   */
  async execute(
    request: CheckRequest,
    signal: AbortSignal,
  ): Promise<EvidenceObservation> {
    signal.throwIfAborted()
    const observation: EvidenceObservation = {
      evidenceId: randomUUID(),
      checkId: request.checkId,
      repoId: this.input.candidate.repoId,
      locator: 'unavailable',
      digest: digest(''),
      kind: request.kind,
      version: 'unavailable',
      observedAt: new Date().toISOString(),
      status: 'unavailable',
      excerpt: '',
      complete: false,
    }
    try {
      const parsed = CheckRequest.safeParse(request)
      if (!parsed.success)
        throw new LylflowError(
          'EVALUATION_REQUEST_INVALID',
          'Evidence request is invalid',
        )
      let value = this.findGrant(request.handle)
      if (request.cursor) {
        const continuation = this.findGrant(request.cursor)
        if (!continuation || continuation.parent !== request.handle)
          throw new LylflowError(
            'EVALUATION_HANDLE_DENIED',
            'Unknown evidence continuation',
          )
        value = continuation
      }
      if (
        !value ||
        value.kind !== request.kind ||
        (request.query && request.kind !== 'search_wiki')
      )
        throw new LylflowError(
          'EVALUATION_HANDLE_DENIED',
          'Unknown or incompatible evidence grant',
        )
      observation.locator = value.locator
      observation.version = value.version
      const result = await this.collect(value, request, signal)
      signal.throwIfAborted()
      const body = redactEvidenceText(result.body),
        remaining = body.slice(value.offset)
      const contentKey =
        value.contentKey ??
        digest(
          JSON.stringify([
            this.scope,
            body,
            result.version,
            result.rawDigest ?? digest(result.body),
          ]),
        )
      const room =
        this.context.config.evaluation.toolResultBytes -
        Buffer.byteLength(JSON.stringify(observation)) -
        500
      if (room < 1)
        throw new LylflowError(
          'EVALUATION_RESULT_LIMIT',
          'Evidence result budget cannot hold observation metadata',
        )
      observation.excerpt = prefix(remaining, room)
      observation.digest = digest(observation.excerpt)
      observation.version = result.version
      observation.status = 'available'
      if (result.comparisonScope)
        observation.comparisonScope = result.comparisonScope
      const previousPrefix = this.readPrefixes.get(contentKey) ?? 0
      const nextPrefix =
        value.offset <= previousPrefix
          ? Math.max(previousPrefix, value.offset + observation.excerpt.length)
          : previousPrefix
      observation.complete = result.complete && nextPrefix === body.length
      if (observation.excerpt.length < remaining.length) {
        if (!value.contentKey)
          this.context.store.writeChunked(
            'evaluation-evidence-content:' + this.input.candidate.repoId,
            contentKey,
            {
              owner: this.scope,
              body,
              version: result.version,
              complete: result.complete,
              rawDigest: digest(result.body),
              ...(result.comparisonScope
                ? { comparisonScope: result.comparisonScope }
                : {}),
            },
          )
        const child = {
          ...value,
          offset: value.offset + observation.excerpt.length,
          parent: request.handle,
          contentKey,
        }
        const next = this.saveGrant({
          ...child,
          handle: 'evidence-handle:' + digest(JSON.stringify(child)),
        })
        observation.contentRef = next.handle
      }
      this.context.store.writeChunked(
        'evaluation-evidence-receipts:' + this.input.candidate.repoId,
        observation.evidenceId,
        Receipt.parse({
          owner: this.scope,
          grant: value,
          rawDigest: result.rawDigest ?? digest(result.body),
          version: result.version,
          observationDigest: digest(JSON.stringify(observation)),
        }),
      )
      this.readPrefixes.set(contentKey, nextPrefix)
      return observation
    } catch (error) {
      signal.throwIfAborted()
      if (
        error instanceof LylflowError &&
        error.code === 'LYLFLOW_PROCESS_RETAINED'
      )
        throw error
      observation.errorCode =
        error instanceof LylflowError
          ? error.code
          : 'LYLFLOW_EVALUATION_READ_FAILED'
      observation.status = 'unavailable'
      observation.complete = false
      observation.excerpt =
        'Evidence could not be read; the claim remains unresolved.'
      observation.digest = digest(observation.excerpt)
      this.context.store.writeChunked(
        'evaluation-evidence-failures:' + this.input.candidate.repoId,
        observation.evidenceId,
        {
          owner: this.scope,
          observationDigest: digest(JSON.stringify(observation)),
        },
      )
      return observation
    }
  }

  /** Re-read mutable evidence before report reuse or admission; checks never rerun verification.
   * @param repoId Requested project; foreign namespaces are refused.
   * @param runId Existing persisted investigation with Host receipts for every referenced observation.
   * @param signal Cancels actual-file, source and corpus validation.
   * @returns Freshness and managed Wiki versions; any unknown evidence prevents reuse.
   */
  async validateInvestigationEvidence(
    repoId: string,
    runId: string,
    signal: AbortSignal,
  ): Promise<{
    valid: boolean
    reason?: string
    evidenceVersions?: { locator: string; version: string }[]
  }> {
    signal.throwIfAborted()
    const invalid = (reason: string) => ({ valid: false, reason })
    if (repoId !== this.input.candidate.repoId)
      return invalid('Investigation belongs to another project')
    const run = this.context.store.investigation(repoId, runId)
    if (!run || !run.evidenceIds.length)
      return invalid('Investigation does not exist or has no Host evidence')
    try {
      const versions: { locator: string; version: string }[] = []
      for (const source of this.input.sources) {
        if (
          digest(await this.context.readSource(source.ref, signal)) !==
          source.ref.digest
        )
          return invalid('Initial source changed')
      }
      for (const page of [this.input.previous, ...this.input.related])
        if (page) {
          const current = await this.context.wiki.read(page.pageId, true)
          if (
            !current ||
            current.digest !== page.digest ||
            this.pageVersion(page.pageId, current.digest) !==
              page.digest + ':' + page.generation
          )
            return invalid('Initial Wiki evidence changed')
          versions.push({
            locator: page.pageId,
            version: this.pageVersion(page.pageId, current.digest),
          })
        }
      if (
        digest(
          await projectRules(
            this.context.config.wikiRoot,
            repoId,
            this.context.config.evaluation.inputBytes,
          ),
        ) !== this.input.rules.digest
      )
        return invalid('Project rules changed')
      const seen = new Set<string>()
      let cursor = ''
      for (;;) {
        const page = this.context.store.observations(
          repoId,
          runId,
          cursor,
          this.context.config.limits.pageRows,
        )
        for (const observation of page.items) {
          signal.throwIfAborted()
          if (observation.status !== 'available') {
            const failure = this.context.store.readChunked(
              'evaluation-evidence-failures:' + repoId,
              observation.evidenceId,
              z.object({ owner: z.string(), observationDigest: z.string() }),
            )
            if (
              !failure ||
              failure.owner !== this.scope ||
              failure.observationDigest !== digest(JSON.stringify(observation))
            )
              return invalid(
                'Unavailable observation has no matching Host receipt',
              )
            seen.add(observation.evidenceId)
            continue
          }
          const receipt = this.context.store.readChunked(
            'evaluation-evidence-receipts:' + repoId,
            observation.evidenceId,
            Receipt,
          )
          if (
            !receipt ||
            receipt.owner !== this.scope ||
            receipt.observationDigest !== digest(JSON.stringify(observation))
          )
            return invalid('Observation has no matching Host receipt')
          if (!(await this.fresh(receipt, signal)))
            return invalid('Investigation evidence version changed')
          seen.add(observation.evidenceId)
          if (receipt.grant.resource === 'wiki')
            versions.push({
              locator: receipt.grant.locator,
              version: receipt.version,
            })
        }
        if (!page.nextCursor) break
        cursor = page.nextCursor
      }
      if (run.evidenceIds.some((id) => !seen.has(id)))
        return invalid(
          'Investigation references unknown or unavailable evidence',
        )
      return { valid: true, evidenceVersions: versions }
    } catch (error) {
      signal.throwIfAborted()
      if (
        error instanceof LylflowError &&
        error.code === 'LYLFLOW_PROCESS_RETAINED'
      )
        throw error
      return invalid('Evidence freshness could not be established')
    }
  }
  private async fresh(receipt: Receipt, signal: AbortSignal): Promise<boolean> {
    if (receipt.grant.resource === 'verification')
      return (
        receipt.version ===
        verificationIdentity(this.verificationContext(), receipt.grant.locator)
      )
    if (receipt.grant.resource === 'search') {
      const corpus = await this.context.index.currentCorpus(
        this.input.candidate.repoId,
        signal,
      )
      return (
        corpus.coverage.status === 'complete' &&
        corpus.corpusSnapshotDigest === receipt.version
      )
    }
    const { contentKey: _content, ...sourceGrant } = receipt.grant
    const current = await this.collect(
      sourceGrant,
      {
        checkId: 'freshness',
        claimId: 'freshness',
        reason: 'Validate evidence version',
        kind: receipt.grant.kind,
        handle: receipt.grant.handle,
      },
      signal,
    )
    return (
      digest(current.body) === receipt.rawDigest &&
      current.version === receipt.version
    )
  }
}

/** Construct production readers without granting access to arbitrary paths or mutable checkouts.
 * @param input Frozen, Host-owned source references and candidate identity.
 * @param context Task readers; a supplied source reader must reconstruct composite task facts authoritatively.
 * @returns Candidate-scoped tools using actual project raw files, Wiki files and fixed Git objects by default.
 */
export function createTaskEvidenceTools(
  input: EvaluationInput,
  context: Omit<EvidenceToolsContext, 'readSource'> & {
    readSource?: EvidenceToolsContext['readSource']
  },
): EvidenceTools {
  const readSource =
    context.readSource ??
    (async (ref: SourceRef, signal: AbortSignal) => {
      signal.throwIfAborted()
      const artifact = /^evaluation-source:([a-f0-9]{64})$/.exec(ref.locator)
      if (artifact) {
        if (ref.kind !== 'raw' || artifact[1] !== ref.digest)
          throw new LylflowError(
            'EVALUATION_HANDLE_DENIED',
            'Source artifact identity differs from its reference',
          )
        const record = context.store.readChunked(
          'evaluation-source-artifacts:' + input.candidate.repoId,
          artifact[1]!,
          z.object({
            body: z.string(),
            originLocator: z.string(),
            originDigest: z.string().optional(),
          }),
        )
        if (!record || digest(record.body) !== ref.digest)
          throw new LylflowError(
            'EVALUATION_SOURCE_CHANGED',
            'Immutable source artifact is missing or changed',
          )
        return record.body
      }
      if (ref.kind === 'wiki') {
        if (
          !ref.locator.startsWith(
            'projects/repo-' + input.candidate.repoId + '/',
          )
        )
          throw new LylflowError(
            'EVALUATION_HANDLE_DENIED',
            'Foreign Wiki source',
          )
        const page = await context.wiki.read(ref.locator, true)
        if (!page)
          throw new LylflowError(
            'EVALUATION_EVIDENCE_UNAVAILABLE',
            'Source Wiki page is unavailable',
          )
        return page.body
      }
      const fixed = /^([a-f0-9]{40,64}):(.+)$/.exec(ref.locator)
      if (fixed) {
        if (
          fixed[1] !== input.baselineSha ||
          !SourcePath.safeParse(fixed[2]).success
        )
          throw new LylflowError(
            'EVALUATION_HANDLE_DENIED',
            'Source commit or path differs from its baseline',
          )
        const repo = context.config.repositories.find(
          (repo) => repo.repoId === input.candidate.repoId,
        )
        if (!repo || !context.commandPort)
          throw new LylflowError(
            'EVALUATION_EVIDENCE_UNAVAILABLE',
            'Fixed Git source reader is unavailable',
          )
        const git = new Git(context.commandPort, repo.localPath, repo.checks)
        const entry = await git.raw(
          ['ls-tree', '-z', fixed[1]!, '--', fixed[2]!],
          signal,
        )
        const fields = /^(100644|100755) blob [a-f0-9]+\t([^\x00]+)\x00$/.exec(
          entry,
        )
        if (!fields || fields[2] !== fixed[2])
          throw new LylflowError(
            'EVALUATION_HANDLE_DENIED',
            'Source must be a tracked regular file',
          )
        return git.raw(['show', ref.locator], signal)
      }
      if (ref.kind !== 'raw' || !ref.locator.startsWith('raw/'))
        throw new LylflowError(
          'EVALUATION_EVIDENCE_UNAVAILABLE',
          'Source needs an authoritative Host task reader',
        )
      const root = resolve(
        context.config.wikiRoot,
        'projects',
        'repo-' + input.candidate.repoId,
      )
      const layout = context.wiki.catalog
        ? await context.wiki.catalog.resolve(input.candidate.repoId)
        : {
            repoId: input.candidate.repoId,
            root,
            raw: resolve(root, 'raw'),
            wiki: resolve(root, 'wiki'),
            version: 2 as const,
            migrating: false,
          }
      const path = await resolveProjectPath(layout, 'raw', ref.locator.slice(4))
      const file = await open(path, 'r')
      try {
        const bytes = Buffer.alloc(context.config.evaluation.inputBytes + 1)
        let length = 0
        while (length < bytes.length) {
          signal.throwIfAborted()
          const read = await file.read(
            bytes,
            length,
            bytes.length - length,
            null,
          )
          if (!read.bytesRead) break
          length += read.bytesRead
        }
        if (length > context.config.evaluation.inputBytes)
          throw new LylflowError(
            'EVALUATION_INPUT_LIMIT',
            'Source exceeds the complete input budget',
          )
        signal.throwIfAborted()
        return new TextDecoder('utf-8', { fatal: true }).decode(
          bytes.subarray(0, length),
        )
      } finally {
        await file.close()
      }
    })
  return new EvidenceTools(input, { ...context, readSource })
}
