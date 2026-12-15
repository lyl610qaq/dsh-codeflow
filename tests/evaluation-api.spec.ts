import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { z } from 'zod'
import example from '../config.example.json'
import { ConfigSchema } from '../src/config.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { EvaluationAdmission } from '../src/evaluation/admission.ts'
import { EvaluationReport } from '../src/evaluation/types.ts'
import {
  candidateDigest,
  stableDigest,
  evaluationFingerprint,
} from '../src/evaluation/rules.ts'
import { decideEvaluation } from '../src/evaluation/policy.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { ProjectCatalog } from '../src/wiki/layout.ts'
import { createKbApi } from '../src/wiki/kb-api.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'

test('project report APIs bind cursors to task filters and current file generations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-evaluation-api-'))
  const records = new SqliteStore(':memory:')
  const repository = example.repositories[0]!
  const config = ConfigSchema.parse({
    ...example,
    dataRoot: join(root, 'data'),
    wikiRoot: join(root, 'wiki'),
    repositories: [
      repository,
      {
        ...repository,
        repoId: '999',
        projectId: '999',
        repository: 'other/repository',
      },
    ],
    limits: { ...example.limits, pageRows: 1 },
    wikiWeb: { access: 'local-owner', singleOwner: true },
  })
  const evaluations = new EvaluationStore(records, config.evaluation)
  const admission = new EvaluationAdmission(
    evaluations,
    () => config.evaluation,
  )
  const catalog = new ProjectCatalog(config.dataRoot, config.wikiRoot, records)
  const wiki = new Wiki(
    config.wikiRoot,
    records,
    { maxBytes: 100000, pageSize: 1, exclusive: true },
    catalog,
    admission,
  )
  const api = createKbApi({
    config,
    store: records,
    wiki,
    catalog,
    evaluations,
    initialize: async () => 'import',
    wake() {},
  })
  const server = createServer((req, res) => {
    void api.route.handler(req, res, {} as never)
  })
  const f = makeEvaluationFixture()
  f.candidate.expectedDigest = null
  f.candidate.expectedGeneration = null
  f.assessment.dimensions.toolAccuracy.score = 25
  f.assessment.dimensions.retrievalQuality = {
    status: 'unavailable',
    score: null,
    reason: 'No complete reference',
    evidenceIds: [],
  }
  const makeReport = (
    reportId: string,
    taskId: string,
    repoId = f.candidate.repoId,
  ) =>
    EvaluationReport.parse({
      schemaVersion: 1,
      reportId,
      candidateId: f.candidate.candidateId,
      repoId,
      taskId,
      pageId: f.candidate.pageId.replace(
        'repo-' + f.candidate.repoId,
        'repo-' + repoId,
      ),
      attemptId: f.input.attemptId,
      inputDigest: stableDigest(f.input),
      policyDigest: stableDigest(config.evaluation),
      fingerprint: evaluationFingerprint(f.input, config.evaluation, f.judge),
      candidateDigest: candidateDigest(f.candidate),
      judge: f.judge,
      ruleFacts: f.facts,
      assessment: f.assessment,
      decision: decideEvaluation(f.facts, f.assessment, config.evaluation),
      createdAt: '2026-12-07T00:00:00.000Z',
    })
  try {
    const investigation = {
      runId: 'run-a',
      requestFingerprint: 'request',
      policyDigest: 'policy',
      status: 'inconclusive' as const,
      checks: [
        {
          claimId: 'claim',
          text: 'Writes persist',
          dimensions: ['resultQuality' as const],
          required: true,
          status: 'unresolved' as const,
          supportingIds: [],
          refutingIds: [],
          reason: 'Need evidence',
        },
      ],
      evidenceIds: ['evidence-a', 'evidence-b'],
      stopReason: 'budget_exhausted' as const,
      usage: {
        calls: 2,
        rounds: 1,
        evidenceBytes: 500,
        verificationRuns: 0,
        elapsedMs: 10,
        inputTokens: null,
        outputTokens: null,
      },
    }
    evaluations.saveInvestigation(f.candidate.repoId, investigation)
    evaluations.saveInvestigation('999', {
      ...investigation,
      runId: 'foreign-run',
    })
    evaluations.saveInvestigation(f.candidate.repoId, {
      ...investigation,
      runId: 'oversized-run',
      checks: [
        {
          ...investigation.checks[0]!,
          reason: 'x'.repeat(config.limits.pageBytes),
        },
      ],
    })
    for (const suffix of ['a', 'b']) {
      evaluations.appendObservation(f.candidate.repoId, investigation.runId, {
        evidenceId: 'evidence-' + suffix,
        checkId: 'check-' + suffix,
        repoId: f.candidate.repoId,
        locator: 'src/storage.ts',
        digest: 'digest-' + suffix,
        kind: 'read_repository',
        version: 'commit',
        observedAt: '2026-12-07T00:00:00.000Z',
        status: 'available',
        excerpt: 'password=private-credential\n<script>untrusted</script>',
        complete: true,
      })
      evaluations.saveCheck(f.candidate.repoId, {
        runId: investigation.runId,
        request: {
          checkId: 'check-' + suffix,
          claimId: 'claim',
          reason: 'Inspect code',
          kind: 'read_repository',
          handle: 'granted-code',
        },
        round: 1,
        state: 'finished',
        evidenceId: 'evidence-' + suffix,
      })
    }
    evaluations.saveCandidate(f.candidate)
    const selected = makeReport('b-report', f.candidate.taskId)
    evaluations.saveReport(makeReport('a-report', 'other-task'))
    evaluations.saveReport(selected)
    evaluations.saveReport(makeReport('c-report', 'other-task'))
    evaluations.saveReport(makeReport('foreign-report', 'foreign-task', '999'))
    await wiki.write(f.candidate.pageId, f.candidate.title, f.candidate.body)
    admission.bind(
      {
        repoId: f.candidate.repoId,
        taskId: f.candidate.taskId,
        pageId: f.candidate.pageId,
        candidateId: f.candidate.candidateId,
        candidateDigest: selected.candidateDigest,
        reportId: selected.reportId,
        policyDigest: selected.policyDigest,
        expectedDigest: null,
        expectedGeneration: null,
        investigationDigest: '',
        evidenceVersions: [],
        metadataToken: null,
      },
      {
        digest: (await wiki.read(f.candidate.pageId))!.digest,
        generation: records.get(
          'wiki-generations',
          f.candidate.pageId,
          z.number(),
        )!,
      },
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing address')
    const base = 'http://127.0.0.1:' + address.port + '/dsh-kb/api'
    const query = '?kb=repo-' + f.candidate.repoId
    expect(
      (
        await fetch(
          base + '/evaluations/investigation' + query + '&runId=foreign-run',
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await fetch(
          base + '/evaluations/investigation' + query + '&runId=oversized-run',
        )
      ).status,
    ).toBe(413)
    const investigationPage = await (
      await fetch(base + '/evaluations/investigation' + query + '&runId=run-a')
    ).json()
    expect(investigationPage.state).toMatchObject({
      runId: 'run-a',
      status: 'inconclusive',
      stopReason: 'budget_exhausted',
      usage: { inputTokens: null },
    })
    expect(investigationPage.items).toHaveLength(1)
    expect(investigationPage.items[0].excerpt).not.toContain(
      'private-credential',
    )
    expect(investigationPage.items[0].contentRef).toBeUndefined()
    expect(investigationPage.nextCursor).toBeTruthy()
    const nextInvestigation = await (
      await fetch(
        base +
          '/evaluations/investigation' +
          query +
          '&runId=run-a&cursor=' +
          encodeURIComponent(investigationPage.nextCursor),
      )
    ).json()
    expect(nextInvestigation.items[0].evidenceId).toBe('evidence-b')
    expect(
      (
        await fetch(
          base +
            '/evaluations/investigation' +
            query +
            '&runId=other&cursor=' +
            encodeURIComponent(investigationPage.nextCursor),
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await fetch(
          base +
            '/evaluations/checks' +
            query +
            '&runId=run-a&cursor=' +
            encodeURIComponent(investigationPage.nextCursor),
        )
      ).status,
    ).toBe(400)
    const checkPage = await (
      await fetch(base + '/evaluations/checks' + query + '&runId=run-a')
    ).json()
    expect(checkPage.items).toHaveLength(1)
    expect(checkPage.items[0]).toMatchObject({
      runId: 'run-a',
      evidenceId: 'evidence-a',
      request: { claimId: 'claim' },
    })
    expect((await fetch(base + '/evaluations')).status).toBe(400)
    expect(
      (
        await fetch(
          base + '/evaluations/report' + query + '&reportId=foreign-report',
        )
      ).status,
    ).toBe(404)
    const detail = await (
      await fetch(base + '/evaluations/report' + query + '&reportId=b-report')
    ).json()
    expect(detail.report.assessment.dimensions.toolAccuracy.score).toBe(25)
    expect(detail.report.evidenceRecords).toBeUndefined()
    const first = await (
      await fetch(base + '/evaluations' + query + '&taskId=task-1')
    ).json()
    expect(first.items).toEqual([])
    expect(first.nextCursor).toBeTruthy()
    const second = await (
      await fetch(
        base +
          '/evaluations' +
          query +
          '&taskId=task-1&cursor=' +
          encodeURIComponent(first.nextCursor),
      )
    ).json()
    expect(second.items[0]).toMatchObject({
      reportId: 'b-report',
      decision: 'accepted_with_annotations',
    })
    expect(
      (
        await fetch(
          base +
            '/evaluations' +
            query +
            '&taskId=other-task&cursor=' +
            encodeURIComponent(first.nextCursor),
        )
      ).status,
    ).toBe(400)
    const path = '&path=wiki/concepts/storage.md'
    const current = await (await fetch(base + '/doc' + query + path)).json()
    expect(current.doc.evaluation).toMatchObject({
      status: 'assessed',
      summary: { reportId: 'b-report' },
    })
    await wiki.write(f.candidate.pageId, 'Storage', 'Manual replacement')
    const manual = await (await fetch(base + '/doc' + query + path)).json()
    expect(manual.doc.evaluation).toEqual({ status: 'unassessed' })
    const conflict = await wiki.writeIfRevision(
      f.candidate.pageId,
      'stale-before-manual',
      'Storage',
      'Automatic replacement',
      'automatic-conflict',
    )
    if (conflict.kind !== 'conflict') throw Error('Expected automatic conflict')
    records.save({
      id: f.candidate.taskId,
      target: config.repositories[0]!,
      input: {
        sourceProjectId: '123456',
        externalRequirementId: '1',
        revision: 'v1',
        deliveryKey: 'key',
        title: 'Storage',
        body: 'Evidence',
        sourceUrl: 'https://github.com/o/r/issues/1',
      },
      state: 'blocked',
      resumeAt: 'writing_wiki',
      revision: 1,
      attempts: 1,
      evidence: {
        evaluationInvestigation: {
          candidateId: f.candidate.candidateId,
          ...investigation,
        },
      },
      nextAt: 0,
    })
    const queuePage = await (await fetch(base + '/queue' + query)).json()
    expect(queuePage.items[0].evaluationInvestigation).toMatchObject({
      runId: 'run-a',
      status: 'inconclusive',
      stopReason: 'budget_exhausted',
    })
    records.put(
      'evaluation-conflict-candidates:' + f.candidate.repoId,
      conflict.candidateId,
      { candidateId: f.candidate.candidateId, taskId: f.candidate.taskId },
    )
    const selection = {
      candidateId: conflict.candidateId,
      expectedDigest: manual.doc.digest,
      operationId: 'admin-decision',
      decision: { kind: 'accept' },
    }
    const submit = () =>
      fetch(base + '/conflicts/resolve' + query, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(selection),
      })
    const queued = await submit()
    expect(queued.status).toBe(202)
    expect((await queued.json()).result).toMatchObject({
      taskId: f.candidate.taskId,
      state: 'queued',
    })
    expect(records.task(f.candidate.taskId)?.state).toBe('writing_wiki')
    expect((await submit()).status).toBe(202)
  } finally {
    await api.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await wiki.close()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
})
