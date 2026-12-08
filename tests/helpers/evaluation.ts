/** Complete evidence fixtures shared by evaluation storage, policy and workflow tests. */
import {
  Candidate,
  EvaluationInput,
  JudgeAssessment,
  RuleFacts,
} from '../../src/evaluation/types.ts'
import { EvaluationPolicy } from '../../src/evaluation/policy.ts'
import { digest } from '../../src/ids.ts'
import {
  computeLineDifference,
  stableDigest,
} from '../../src/evaluation/rules.ts'
import { buildRetrievalSnapshot } from '../../src/evaluation/retrieval.ts'

/** Return independent valid evidence with each required content score at its threshold. */
export function makeEvaluationFixture() {
  const body = '# Storage\n\nWrites persist before acknowledgement.\n'
  const source = {
    id: 'raw-1',
    kind: 'raw' as const,
    locator: 'raw/source-1.md',
    digest: digest(body),
  }
  const candidate = Candidate.parse({
    candidateId: 'candidate-1',
    repoId: '123456',
    taskId: 'task-1',
    pageId: 'projects/repo-123456/concepts/storage',
    title: 'Storage',
    body,
    sourceRefs: [source],
    expectedDigest: digest('# Storage\n'),
    expectedGeneration: 1,
  })
  const snapshot = buildRetrievalSnapshot({
    repoId: candidate.repoId,
    query: 'storage persistence',
    model: 'fixture',
    topK: 1,
    baselineSha: 'baseline-1',
    purpose: 'requirement',
    ranked: [
      {
        pageId: candidate.pageId,
        digest: digest(body),
        generation: 1,
        score: 1,
      },
    ],
    injected: [
      {
        pageId: candidate.pageId,
        title: candidate.title,
        body,
        digest: digest(body),
        generation: 1,
        score: 1,
        sources: [],
        truncated: false,
      },
    ],
    coverage: { status: 'complete', reason: 'Exact captured context' },
  })
  const evidenceRecords = [
    {
      id: 'trace-1',
      kind: 'tool',
      body: JSON.stringify({
        id: 'trace-1',
        scope: {
          repoId: candidate.repoId,
          taskId: candidate.taskId,
          attemptId: 'attempt-1',
          sessionId: 'child-1',
          phase: 'implementing',
        },
        callId: 'provider-call-1',
        sequence: 1,
        tool: 'read',
        arguments: { path: 'raw/source-1.md' },
        status: 'success',
        truncated: false,
      }),
    },
    {
      id: 'retrieval-1',
      kind: 'retrieval',
      body: JSON.stringify({
        snapshot,
        reference: {
          repoId: candidate.repoId,
          queryDigest: snapshot.queryDigest,
          snapshotDigest: snapshot.snapshotDigest,
          referenceVersion: 'fixture-1',
          baselineSha: snapshot.baselineSha,
          expectedPageIds: [candidate.pageId],
          complete: true,
        },
      }),
    },
  ]
  const input = EvaluationInput.parse({
    candidate,
    attemptId: 'attempt-1',
    baselineSha: 'baseline-1',
    sources: [{ ref: source, body }],
    rules: {
      body: 'Cite persisted evidence.',
      digest: digest('Cite persisted evidence.'),
    },
    previous: {
      pageId: candidate.pageId,
      title: 'Storage',
      body: '# Storage\n',
      digest: candidate.expectedDigest,
      generation: 1,
    },
    related: [],
    toolTraceIds: ['trace-1'],
    retrievalIds: ['retrieval-1'],
    evidenceDigest: stableDigest(evidenceRecords),
    evidenceRecords,
    coverage: {
      toolTrace: {
        status: 'complete',
        reason: 'One captured and assessed call',
      },
      retrieval: {
        status: 'complete',
        reason: 'One captured query and injected page',
      },
    },
    rubricVersion: 1,
  })
  const facts = RuleFacts.parse({
    sourceIntegrity: {
      status: 'valid',
      reason: 'Source digest verified',
      evidenceIds: [source.id],
    },
    candidateEmpty: false,
    difference: computeLineDifference(input.previous!.body, body),
    comparisonCount: 1,
    toolAccuracy: {
      correct: 1,
      incorrect: 0,
      unassessable: 0,
      total: 1,
      score: 100,
      coverage: 1,
    },
    retrieval: { precision: 1, recall: 1 },
  })
  function dimension(value: number) {
    return {
      status: 'scored' as const,
      score: value,
      reason: 'Supported by the captured source',
      evidenceIds: [source.id],
    }
  }
  const assessment = JudgeAssessment.parse({
    dimensions: {
      toolAccuracy: dimension(100),
      resultQuality: dimension(90),
      contentDifference: dimension(facts.difference.ratio),
      sourceCredibility: dimension(90),
      completeness: dimension(80),
      consistency: dimension(90),
      retrievalQuality: dimension(100),
    },
    toolCalls: [
      {
        callId: 'trace-1',
        judgment: 'correct',
        reason: 'Read the cited source',
        evidenceIds: [source.id],
      },
    ],
    change: {
      kind: 'addition',
      effectiveIncrement: 'Documents acknowledgement ordering',
      evidenceIds: [source.id],
    },
    findings: [],
  })
  return {
    candidate,
    input,
    facts,
    assessment,
    policy: EvaluationPolicy.parse({}),
    judge: { provider: 'fixture', model: 'judge-fixture' },
  }
}
