import { expect, test } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import {
  holdPageRevision,
  releasePageHold,
  canIndexRevision,
  evaluationRevisionStatus,
} from '../src/evaluation/eligibility.ts'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { Wiki } from '../src/wiki/provider.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import { Candidate } from '../src/evaluation/types.ts'
import type { EvaluationInput } from '../src/evaluation/types.ts'
import type { Config } from '../src/config.ts'
import {
  queueEvaluatedResolution,
  createConflictEvaluator,
} from '../src/evaluation/conflicts.ts'
import { EvaluationAdmission } from '../src/evaluation/admission.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import { WikiIndex } from '../src/wiki/vector-index.ts'
import { digest } from '../src/ids.ts'
import { EvaluationService } from '../src/evaluation/service.ts'
import { stableDigest } from '../src/evaluation/rules.ts'
import { Task } from '../src/store.ts'
import { archive, projectRules } from '../src/wiki/project.ts'
import {
  createEvidenceHandles,
  createTaskEvidenceTools,
} from '../src/evaluation/evidence-tools.ts'
import {
  createActiveJudge,
  assessWithEvidence,
} from './helpers/active-evaluation.ts'

function workflowTools(
  input: EvaluationInput,
  config: Config,
  wiki: Wiki,
  store: EvaluationStore,
) {
  const index = new WikiIndex(
    store.records,
    wiki,
    {
      model: 'fixture',
      async embed() {
        return [1]
      },
    },
    {
      maxRows: 5,
      maxBytes: store.records.maxRecordBytes,
      dimensions: 1,
      topK: 1,
    },
  )
  return createTaskEvidenceTools(input, {
    config,
    wiki,
    index,
    store,
    task: {
      id: input.candidate.taskId,
      target: config.repositories.find(
        (repo) => repo.repoId === input.candidate.repoId,
      )!,
    },
  })
}

async function bindInput(input: EvaluationInput, config: Config) {
  const rules = await projectRules(
    config.wikiRoot,
    input.candidate.repoId,
    config.evaluation.inputBytes,
  )
  input.rules = { body: rules, digest: digest(rules) }
  input.evidenceHandles = createEvidenceHandles(input, config)
}

async function withExternalSelection(
  run: (value: {
    wiki: Wiki
    records: SqliteStore
    evaluations: EvaluationStore
    config: ReturnType<typeof ConfigSchema.parse>
    conflictId: string
    filePath: string
    evaluator: ReturnType<typeof createConflictEvaluator>
    taskId: string
  }) => Promise<void>,
  onAssessment?: (
    assessment: ReturnType<typeof makeEvaluationFixture>['assessment'],
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'judge-selection-race-')),
    records = new SqliteStore(':memory:')
  const config = ConfigSchema.parse({
    ...example,
    wikiRoot: root,
    dataRoot: root,
    repositories: [{ ...example.repositories[0], repoId: '44' }],
  })
  const f = makeEvaluationFixture(),
    evaluations = new EvaluationStore(records, config.evaluation)
  const wiki = new Wiki(
    root,
    records,
    { maxBytes: 16384, pageSize: 5, exclusive: false },
    undefined,
    new EvaluationAdmission(
      evaluations,
      () => config.evaluation,
      (input) => workflowTools(input, config, wiki, evaluations),
    ),
  )
  try {
    await archive(root, '44', 'source-1.md', f.input.sources[0]!.body)
    await wiki.write(id, 'A', 'Original')
    const current = (await wiki.read(id))!
    const candidate = Candidate.parse({
      ...f.candidate,
      repoId: '44',
      pageId: id,
      title: 'A',
      body: 'Approved automatic body',
      expectedDigest: current.digest,
      expectedGeneration: 1,
    })
    const assessment = structuredClone(f.assessment)
    assessment.toolCalls = []
    const input = {
      ...f.input,
      candidate,
      previous: {
        pageId: id,
        title: 'A',
        body: current.body,
        digest: current.digest,
        generation: 1,
      },
      related: [],
      toolTraceIds: [],
      retrievalIds: [],
      evidenceRecords: [],
    }
    evaluations.saveCandidate(candidate)
    await bindInput(input, config)
    const report = await new EvaluationService(
      evaluations,
      config.evaluation,
      createActiveJudge(f.judge, assessment),
      (input) => workflowTools(input, config, wiki, evaluations),
    ).evaluate(input, new AbortController().signal)
    const conflict = await wiki.writeEvaluated(
      candidate,
      await wiki.admission!.authorize(candidate, report.reportId),
      new AbortController().signal,
    )
    if (conflict.kind !== 'conflict') throw Error('Expected automatic conflict')
    records.save(
      Task.parse({
        id: candidate.taskId,
        target: { ...example.repositories[0], repoId: '44' },
        input: {
          sourceProjectId: 'x',
          externalRequirementId: 'x',
          revision: '1',
          deliveryKey: 'x',
          title: 'A',
          body: '',
          sourceUrl: 'https://github.com/o/r',
        },
        state: 'blocked',
        resumeAt: 'writing_wiki',
        revision: 0,
        attempts: 0,
        nextAt: 0,
        evidence: { wikiConflict: conflict.candidateId },
      }),
    )
    const index = new WikiIndex(
      records,
      wiki,
      {
        model: 'fixture',
        async embed() {
          return [1]
        },
      },
      { maxRows: 5, maxBytes: records.maxRecordBytes, dimensions: 1, topK: 1 },
    )
    const evaluator = createConflictEvaluator({
      wiki,
      index,
      evaluations,
      config,
      compile: async () => {
        throw Error('must not compile')
      },
      readSource: async () => {
        throw Error('must reuse fixed evidence')
      },
      judge: {
        identity: f.judge,
        async assess(input, runtime, signal) {
          const value = structuredClone(assessment)
          for (const dimension of Object.values(value.dimensions))
            dimension.evidenceIds = input.sources.map((source) => source.ref.id)
          value.change.evidenceIds = input.sources.map(
            (source) => source.ref.id,
          )
          const checked = await assessWithEvidence(
            input,
            runtime,
            signal,
            value,
          )
          await onAssessment?.(checked)
          return checked
        },
      },
    })
    await run({
      wiki,
      records,
      evaluations,
      config,
      conflictId: conflict.candidateId,
      filePath: join(root, 'wiki', ...id.split('/')) + '.md',
      evaluator,
      taskId: candidate.taskId,
    })
  } finally {
    await wiki.close()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
}

test('quality rejection also excludes an unapproved external edit made while the Judge was running', async () => {
  let changeFile: () => Promise<void> = async () => {
    throw Error('Selection is not prepared')
  }
  const selected = '# A\n\nLow quality selected body\n'
  const newer = '# A\n\nUnapproved newer external body\n'
  await withExternalSelection(
    async ({
      wiki,
      records,
      evaluations,
      conflictId,
      filePath,
      evaluator,
      taskId,
    }) => {
      const original = (await wiki.read(id))!
      await writeFile(filePath, selected)
      await queueEvaluatedResolution(
        {
          repoId: '44',
          candidateId: conflictId,
          operationId: 'quality-reject-race',
          expectedDigest: digest(selected),
          decision: { kind: 'merge', text: selected },
        },
        { wiki, evaluations },
      )
      changeFile = () => writeFile(filePath, newer)
      const result = await evaluator.resumeEvaluatedResolution(
        records.task(taskId)!,
        new AbortController().signal,
      )
      expect(result.outcome).toBe('rejected')
      expect(canIndexRevision(records, '44', id, digest(selected), 1)).toBe(
        false,
      )
      expect(canIndexRevision(records, '44', id, digest(newer), 1)).toBe(false)
      expect(canIndexRevision(records, '44', id, original.digest, 1)).toBe(true)
    },
    async (assessment) => {
      assessment.dimensions.resultQuality = {
        status: 'scored',
        score: 89,
        reason: 'Low quality selected body',
        evidenceIds: assessment.dimensions.resultQuality.evidenceIds,
      }
      await changeFile()
    },
  )
})

test('operator rejection keeps the actual unapproved external revision out of recall and removes candidate input copies', async () => {
  await withExternalSelection(
    async ({
      wiki,
      records,
      evaluations,
      conflictId,
      filePath,
      evaluator,
      taskId,
    }) => {
      const text = '# A\n\nExternal unapproved body\n'
      await writeFile(filePath, text)
      await queueEvaluatedResolution(
        {
          repoId: '44',
          candidateId: conflictId,
          operationId: 'reject-external',
          expectedDigest: digest(text),
          decision: { kind: 'reject', reason: 'Do not admit' },
        },
        { wiki, evaluations },
      )
      const result = await evaluator.resumeEvaluatedResolution(
        records.task(taskId)!,
        new AbortController().signal,
      )
      expect(result.outcome).toBe('rejected')
      expect(canIndexRevision(records, '44', id, digest(text), 1)).toBe(false)
      expect(evaluations.input('44', result.reportId)).toBeUndefined()
      expect(evaluations.report('44', result.reportId)).toBeDefined()
    },
  )
})

test('rejecting an external candidate preserves the unchanged original revision for recall', async () => {
  await withExternalSelection(
    async ({ wiki, records, evaluations, conflictId, evaluator, taskId }) => {
      const original = (await wiki.read(id))!
      await queueEvaluatedResolution(
        {
          repoId: '44',
          candidateId: conflictId,
          operationId: 'reject-without-edit',
          expectedDigest: original.digest,
          decision: { kind: 'reject', reason: 'Keep original knowledge' },
        },
        { wiki, evaluations },
      )
      const result = await evaluator.resumeEvaluatedResolution(
        records.task(taskId)!,
        new AbortController().signal,
      )
      expect(result.outcome).toBe('rejected')
      expect(canIndexRevision(records, '44', id, original.digest, 1)).toBe(true)
      expect((await wiki.read(id))?.digest).toBe(original.digest)
    },
  )
})

test('operator rejection blocks an external edit saved after the rejection was queued', async () => {
  await withExternalSelection(
    async ({
      wiki,
      records,
      evaluations,
      conflictId,
      filePath,
      evaluator,
      taskId,
    }) => {
      const original = (await wiki.read(id))!
      await queueEvaluatedResolution(
        {
          repoId: '44',
          candidateId: conflictId,
          operationId: 'reject-before-edit',
          expectedDigest: original.digest,
          decision: { kind: 'reject', reason: 'Do not admit candidate' },
        },
        { wiki, evaluations },
      )
      const edited = '# A\n\nUnapproved edit after queued rejection\n'
      await writeFile(filePath, edited)
      await evaluator.resumeEvaluatedResolution(
        records.task(taskId)!,
        new AbortController().signal,
      )
      expect(canIndexRevision(records, '44', id, digest(edited), 1)).toBe(false)
    },
  )
})

test('external commit recovery restores the managed baseline after the write completed before its task checkpoint', async () => {
  await withExternalSelection(
    async ({
      wiki,
      records,
      evaluations,
      conflictId,
      filePath,
      evaluator,
      taskId,
    }) => {
      const selected = '# A\n\nCommitted selection\n'
      await writeFile(filePath, selected)
      await queueEvaluatedResolution(
        {
          repoId: '44',
          candidateId: conflictId,
          operationId: 'commit-checkpoint',
          expectedDigest: digest(selected),
          decision: { kind: 'merge', text: selected },
        },
        { wiki, evaluations },
      )
      const confirm = wiki.confirmEvaluatedExternal.bind(wiki)
      wiki.confirmEvaluatedExternal = async (...args) => {
        await confirm(...args)
        throw Error('Interrupted after external commit')
      }
      const task = records.task(taskId)!
      try {
        await expect(
          evaluator.resumeEvaluatedResolution(
            task,
            new AbortController().signal,
          ),
        ).rejects.toThrow('Interrupted after external commit')
      } finally {
        wiki.confirmEvaluatedExternal = confirm
      }
      const result = await evaluator.resumeEvaluatedResolution(
        task,
        new AbortController().signal,
      )
      expect(result.written?.digest).toBe(digest(selected))
      expect(records.get('managed-pages', id, z.string())).toBe(
        digest(selected),
      )
      expect(records.get('wiki-generations', id, z.number())).toBe(2)
    },
  )
})

test('source evidence failures use the evaluation retry budget while retaining the selected candidate', async () => {
  await withExternalSelection(
    async ({
      wiki,
      records,
      evaluations,
      conflictId,
      filePath,
      evaluator,
      taskId,
    }) => {
      const selected = '# A\n\nSelected knowledge\n'
      await writeFile(filePath, selected)
      await queueEvaluatedResolution(
        {
          repoId: '44',
          candidateId: conflictId,
          operationId: 'source-unavailable',
          expectedDigest: digest(selected),
          decision: { kind: 'merge', text: selected },
        },
        { wiki, evaluations },
      )
      const original = records.get(
        'conflicts:44',
        conflictId,
        z.object({ evaluated: z.object({ reportId: z.string() }) }),
      )!
      evaluations.deleteChunked(
        'evaluation-inputs:44',
        original.evaluated.reportId,
      )
      const task = records.task(taskId)!
      let candidateId: string | undefined
      for (let attempt = 1; attempt <= 3; attempt++) {
        await expect(
          evaluator.resumeEvaluatedResolution(
            task,
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_RETRY' })
        const retry = z
          .object({ candidateId: z.string(), attempts: z.number() })
          .parse(task.evidence.evaluationRetry)
        candidateId ??= retry.candidateId
        expect(retry).toMatchObject({ candidateId, attempts: attempt })
        expect(evaluations.candidate('44', retry.candidateId)?.body).toBe(
          'Selected knowledge',
        )
      }
    },
  )
})

test('an external edit after selection invalidates the stale operation and permits explicit reselection', async () => {
  await withExternalSelection(
    async ({
      wiki,
      records,
      evaluations,
      conflictId,
      filePath,
      evaluator,
      taskId,
    }) => {
      const selected = '# A\n\nFirst selected version\n',
        newer = '# A\n\nNewer external version\n'
      await writeFile(filePath, selected)
      await queueEvaluatedResolution(
        {
          repoId: '44',
          candidateId: conflictId,
          operationId: 'selection-1',
          expectedDigest: digest(selected),
          decision: { kind: 'merge', text: selected },
        },
        { wiki, evaluations },
      )
      await writeFile(filePath, newer)
      await expect(
        evaluator.resumeEvaluatedResolution(
          records.task(taskId)!,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'LYLFLOW_WIKI_SELECTION_STALE' })
      expect(canIndexRevision(records, '44', id, digest(newer), 1)).toBe(false)
      await expect(
        queueEvaluatedResolution(
          {
            repoId: '44',
            candidateId: conflictId,
            operationId: 'selection-2',
            expectedDigest: digest(newer),
            decision: { kind: 'merge', text: newer },
          },
          { wiki, evaluations },
        ),
      ).resolves.toMatchObject({ state: 'queued' })
    },
  )
})

test('an evaluated automatic conflict registers its external hold before the file is edited', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-automatic-hold-'))
  const records = new SqliteStore(':memory:')
  const fixture = makeEvaluationFixture()
  const config = ConfigSchema.parse({
    ...example,
    wikiRoot: root,
    repositories: [{ ...example.repositories[0], repoId: '44' }],
  })
  const evaluations = new EvaluationStore(records, fixture.policy)
  const wiki = new Wiki(
    root,
    records,
    { maxBytes: 4096, pageSize: 5, exclusive: false },
    undefined,
    new EvaluationAdmission(
      evaluations,
      () => fixture.policy,
      (input) => workflowTools(input, config, wiki, evaluations),
    ),
  )
  try {
    await archive(root, '44', 'source-1.md', fixture.input.sources[0]!.body)
    await wiki.write(id, 'A', 'Original body')
    const original = (await wiki.read(id))!
    const candidate = Candidate.parse({
      ...fixture.candidate,
      candidateId: 'external-candidate',
      repoId: '44',
      pageId: id,
      title: 'A',
      body: 'Evaluated body',
      expectedDigest: original.digest,
      expectedGeneration: 1,
    })
    evaluations.saveCandidate(candidate)
    const assessment = structuredClone(fixture.assessment)
    assessment.toolCalls = []
    const input = {
      ...fixture.input,
      candidate,
      previous: {
        pageId: id,
        title: original.title,
        body: original.body,
        digest: original.digest,
        generation: 1,
      },
      toolTraceIds: [],
      retrievalIds: [],
      evidenceRecords: [],
      evidenceDigest: stableDigest([]),
    }
    await bindInput(input, config)
    const report = await new EvaluationService(
      evaluations,
      fixture.policy,
      createActiveJudge(fixture.judge, assessment),
      (input) => workflowTools(input, config, wiki, evaluations),
    ).evaluate(input, new AbortController().signal)
    const put = records.put.bind(records)
    records.put = (collection, key, value) => {
      if (collection === 'evaluation-eligibility:44')
        throw Error('Hold storage failed')
      put(collection, key, value)
    }
    await expect(
      wiki.writeEvaluated(
        candidate,
        await wiki.admission!.authorize(candidate, report.reportId),
        new AbortController().signal,
      ),
    ).rejects.toThrow('Hold storage failed')
    expect(records.count('conflicts:44')).toBe(0)
    records.put = put
    const conflict = await wiki.writeEvaluated(
      candidate,
      await wiki.admission!.authorize(candidate, report.reportId),
      new AbortController().signal,
    )
    expect(conflict.kind).toBe('conflict')
    expect(canIndexRevision(records, '44', id, original.digest, 1)).toBe(true)
    expect(
      canIndexRevision(records, '44', id, 'externally-saved-new-digest', 1),
    ).toBe(false)
    expect((await wiki.read(id))?.digest).toBe(original.digest)
    if (conflict.kind === 'conflict') {
      expect(
        records.get(
          'conflicts:44',
          conflict.candidateId,
          z.object({ evaluated: z.object({ reportId: z.string() }) }),
        )?.evaluated.reportId,
      ).toBe(report.reportId)
      await expect(
        wiki.resolveConflict(
          '44',
          conflict.candidateId,
          { kind: 'accept' },
          original.digest,
          'bypass',
        ),
      ).rejects.toThrow('queued')
    }
  } finally {
    await wiki.close()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
})

test.each([false, true])(
  'recovery binds only the exact evaluated pending file after publication (tampered: %s)',
  async (tampered) => {
    const root = await mkdtemp(join(tmpdir(), 'lylflow-admission-recovery-'))
    const records = new SqliteStore(':memory:')
    const fixture = makeEvaluationFixture()
    const config = ConfigSchema.parse({
      ...example,
      wikiRoot: root,
      repositories: [{ ...example.repositories[0], repoId: '44' }],
    })
    const evaluations = new EvaluationStore(records, fixture.policy)
    const wiki = new Wiki(
      root,
      records,
      { maxBytes: 4096, pageSize: 5, exclusive: true },
      undefined,
      new EvaluationAdmission(
        evaluations,
        () => fixture.policy,
        (input) => workflowTools(input, config, wiki, evaluations),
      ),
    )
    const put = records.put.bind(records)
    try {
      await archive(root, '44', 'source-1.md', fixture.input.sources[0]!.body)
      await wiki.write(id, 'A', 'Original body')
      const original = (await wiki.read(id))!
      const candidate = Candidate.parse({
        ...fixture.candidate,
        candidateId: 'crash-candidate',
        repoId: '44',
        pageId: id,
        title: 'A',
        body: 'Evaluated published body',
        expectedDigest: original.digest,
        expectedGeneration: 1,
      })
      evaluations.saveCandidate(candidate)
      const assessment = structuredClone(fixture.assessment)
      assessment.toolCalls = []
      const input = {
        ...fixture.input,
        candidate,
        previous: {
          pageId: id,
          title: original.title,
          body: original.body,
          digest: original.digest,
          generation: 1,
        },
        toolTraceIds: [],
        retrievalIds: [],
        evidenceRecords: [],
        evidenceDigest: stableDigest([]),
      }
      await bindInput(input, config)
      const report = await new EvaluationService(
        evaluations,
        fixture.policy,
        createActiveJudge(fixture.judge, assessment),
        (input) => workflowTools(input, config, wiki, evaluations),
      ).evaluate(input, new AbortController().signal)
      records.put = (collection, key, value) => {
        if (
          collection === 'pages:44' &&
          !z.object({ pending: z.boolean().optional() }).parse(value).pending
        )
          throw Error('Crash after file publication')
        put(collection, key, value)
      }
      await expect(
        wiki.writeEvaluated(
          candidate,
          await wiki.admission!.authorize(candidate, report.reportId),
          new AbortController().signal,
        ),
      ).rejects.toThrow('Crash after file publication')
      records.put = put
      const pending = records.get(
        'wiki-pending',
        id,
        z.record(z.string(), z.unknown()),
      )!
      expect(pending.evaluated).toBeDefined()
      if (tampered) {
        const text = '# A\n\nUnreviewed injected body\n'
        const metadata = z
          .record(z.string(), z.unknown())
          .parse(pending.metadata)
        records.put('wiki-pending', id, {
          ...pending,
          text,
          metadata: { ...metadata, digest: digest(text) },
        })
        await expect(wiki.recover()).rejects.toThrow('accepted candidate')
        expect(
          wiki.admission!.currentReport('44', id, digest(text), 2),
        ).toBeUndefined()
      } else {
        await wiki.recover()
        const page = (await wiki.read(id))!
        expect(page.body).toBe(candidate.body)
        expect(
          wiki.admission!.currentReport('44', id, page.digest, 2)?.reportId,
        ).toBe(report.reportId)
        expect(records.get('wiki-pending', id, z.unknown())).toBeUndefined()
      }
    } finally {
      records.put = put
      await wiki.close()
      records.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.each([true, false])(
  'selected external revision is reevaluated without writing the external file (accepted: %s)',
  async (accepted) => {
    const root = await mkdtemp(join(tmpdir(), 'lylflow-external-evaluation-'))
    const records = new SqliteStore(join(root, 'data.sqlite'))
    const fixture = makeEvaluationFixture()
    const config = ConfigSchema.parse({
      ...example,
      dataRoot: root,
      wikiRoot: root,
      repositories: [{ ...example.repositories[0], repoId: '44' }],
    })
    const evaluations = new EvaluationStore(records, config.evaluation)
    const wiki = new Wiki(
      root,
      records,
      { maxBytes: 4096, pageSize: 5, exclusive: false },
      undefined,
      new EvaluationAdmission(
        evaluations,
        () => config.evaluation,
        (input) => workflowTools(input, config, wiki, evaluations),
      ),
    )
    try {
      await archive(root, '44', 'source-1.md', fixture.input.sources[0]!.body)
      await wiki.write(id, 'A', 'Original body')
      const original = (await wiki.read(id))!
      const conflict = await wiki.writeIfRevision(
        id,
        'outdated',
        'A',
        'Automatic candidate',
        'compile',
      )
      if (conflict.kind !== 'conflict') throw Error('Expected conflict')
      const task = {
        id: 'task-1',
        target: {
          sourceId: 'source',
          projectId: 'project',
          repoId: '44',
          repository: 'o/r',
          branch: 'main',
        },
        input: {
          sourceProjectId: 'project',
          externalRequirementId: '1',
          revision: 'v1',
          deliveryKey: 'key',
          title: 'A',
          body: 'source',
          sourceUrl: 'https://github.com/o/r/issues/1',
        },
        state: 'blocked' as const,
        resumeAt: 'writing_wiki' as const,
        revision: 1,
        attempts: 1,
        evidence: { wikiConflict: conflict.candidateId },
        nextAt: 0,
      }
      records.save(task)
      wiki.linkConflict('44', conflict.candidateId, task.id)
      evaluations.saveCandidate(
        Candidate.parse({
          ...fixture.candidate,
          repoId: '44',
          pageId: id,
          taskId: task.id,
          candidateId: 'automatic-1',
        }),
      )
      records.put('evaluation-conflict-candidates:44', conflict.candidateId, {
        candidateId: 'automatic-1',
        taskId: task.id,
      })
      const selectedText = '# A\n\nSelected merged body\n'
      holdPageRevision(records, {
        repoId: '44',
        pageId: id,
        allowedDigest: original.digest,
        allowedGeneration: 1,
        operationId: conflict.candidateId,
        blockedDigest: digest(selectedText),
        reason: 'pending',
      })
      const filePath = join(root, 'wiki', ...id.split('/')) + '.md'
      await writeFile(filePath, selectedText)
      await queueEvaluatedResolution(
        {
          repoId: '44',
          candidateId: conflict.candidateId,
          operationId: 'admin-1',
          expectedDigest: digest(selectedText),
          decision: { kind: 'merge', text: selectedText },
        },
        { wiki, evaluations },
      )
      const index = new WikiIndex(
        records,
        wiki,
        {
          model: 'fixture',
          async embed() {
            return [1, 0]
          },
        },
        {
          maxRows: 5,
          maxBytes: records.maxRecordBytes,
          dimensions: 2,
          topK: 1,
        },
      )
      let assessments = 0
      const evaluator = createConflictEvaluator({
        wiki,
        index,
        evaluations,
        config,
        compile: async () => {
          throw Error('Resolution must not compile again')
        },
        readSource: async () => fixture.input.sources[0]!.body,
        judge: createActiveJudge(fixture.judge, (input) => {
          assessments++
          expect(input.candidate.body).toBe('Selected merged body')
          const assessment = structuredClone(fixture.assessment)
          assessment.toolCalls = []
          assessment.dimensions.resultQuality.score = accepted ? 90 : 89
          return assessment
        }),
      })
      const resumed = records.task(task.id)!
      const result = await evaluator.resumeEvaluatedResolution(
        resumed,
        new AbortController().signal,
      )
      expect(result.outcome).toBe(
        accepted ? 'accepted_with_annotations' : 'rejected',
      )
      expect(await readFile(filePath, 'utf8')).toBe(selectedText)
      expect(
        canIndexRevision(
          records,
          '44',
          id,
          digest(selectedText),
          accepted ? 2 : 1,
        ),
      ).toBe(accepted)
      expect(
        await evaluator.resumeEvaluatedResolution(
          resumed,
          new AbortController().signal,
        ),
      ).toEqual(result)
      expect(assessments).toBe(1)
      const saved = evaluations.readChunked(
        'evaluation-resolutions:44',
        'admin-1',
        z.object({ selectedText: z.string().optional() }),
      )
      expect(saved?.selectedText).toBeUndefined()
      expect(
        records.get(
          'conflicts:44',
          conflict.candidateId,
          z.object({ state: z.string() }),
        )?.state,
      ).toBe(accepted ? 'accepted' : 'quality_rejected')
    } finally {
      await wiki.close()
      records.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

const id = 'projects/repo-44/sources/a'
test('a pending external decision permits only the exact original revision', () => {
  const store = new SqliteStore(':memory:')
  try {
    expect(canIndexRevision(store, '44', id, 'manual-before', 1)).toBe(true)
    holdPageRevision(store, {
      repoId: '44',
      pageId: id,
      allowedDigest: 'original',
      allowedGeneration: 1,
      operationId: 'decision-1',
      blockedDigest: 'candidate',
      reason: 'External automatic candidate is pending evaluation.',
    })
    expect(canIndexRevision(store, '44', id, 'original', 1)).toBe(true)
    expect(canIndexRevision(store, '44', id, 'original', 2)).toBe(false)
    expect(canIndexRevision(store, '44', id, 'candidate', 2)).toBe(false)
    expect(canIndexRevision(store, '44', id, 'later-external-edit', 3)).toBe(
      false,
    )
    expect(evaluationRevisionStatus(store, '44', id, 'candidate', 2)).toBe(
      'pending',
    )
    expect(() =>
      holdPageRevision(store, {
        repoId: '55',
        pageId: id,
        allowedDigest: null,
        allowedGeneration: null,
        operationId: 'other',
        blockedDigest: null,
        reason: 'x',
      }),
    ).toThrow()
  } finally {
    store.close()
  }
})

test('rejected selected digest stays out of retrieval while unrelated manual edits are unevaluated', () => {
  const store = new SqliteStore(':memory:')
  try {
    holdPageRevision(store, {
      repoId: '44',
      pageId: id,
      allowedDigest: 'original',
      allowedGeneration: 1,
      operationId: 'decision-1',
      blockedDigest: 'candidate',
      reason: 'pending',
    })
    releasePageHold(store, {
      repoId: '44',
      pageId: id,
      operationId: 'decision-1',
      digest: 'candidate',
      generation: 2,
      accepted: false,
    })
    expect(canIndexRevision(store, '44', id, 'candidate', 2)).toBe(false)
    expect(canIndexRevision(store, '44', id, 'candidate', 3)).toBe(false)
    expect(evaluationRevisionStatus(store, '44', id, 'candidate', 2)).toBe(
      'rejected',
    )
    expect(canIndexRevision(store, '44', id, 'unrelated-manual', 3)).toBe(true)
    expect(
      evaluationRevisionStatus(store, '44', id, 'unrelated-manual', 3),
    ).toBeUndefined()
  } finally {
    store.close()
  }
})

test('only the matching persistent decision can release its hold', () => {
  const store = new SqliteStore(':memory:')
  try {
    const hold = {
      repoId: '44',
      pageId: id,
      allowedDigest: 'original',
      allowedGeneration: 1,
      operationId: 'decision-1',
      blockedDigest: 'candidate',
      reason: 'pending',
    }
    holdPageRevision(store, hold)
    holdPageRevision(store, hold)
    expect(() =>
      holdPageRevision(store, { ...hold, operationId: 'decision-2' }),
    ).toThrow()
    expect(() =>
      releasePageHold(store, {
        repoId: '44',
        pageId: id,
        operationId: 'late-other-operation',
        digest: 'candidate',
        generation: 2,
        accepted: true,
      }),
    ).toThrow()
    expect(canIndexRevision(store, '44', id, 'candidate', 2)).toBe(false)
    releasePageHold(store, {
      repoId: '44',
      pageId: id,
      operationId: 'decision-1',
      digest: 'candidate',
      generation: 2,
      accepted: true,
    })
    expect(canIndexRevision(store, '44', id, 'candidate', 2)).toBe(true)
  } finally {
    store.close()
  }
})

test('durable automatic selection resumes its original task and operation replays cannot replace the body', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-evaluated-resolution-'))
  const records = new SqliteStore(join(root, 'records.sqlite'))
  const evaluations = new EvaluationStore(
    records,
    makeEvaluationFixture().policy,
  )
  const wiki = new Wiki(root, records, {
    maxBytes: 4096,
    pageSize: 5,
    exclusive: true,
  })
  try {
    await wiki.write(id, 'A', 'Original body')
    const original = (await wiki.read(id))!
    const conflict = await wiki.writeIfRevision(
      id,
      'outdated',
      'A',
      'Automatic candidate',
      'compile',
    )
    if (conflict.kind !== 'conflict') throw Error('Expected conflict')
    const task = {
      id: 'task-1',
      target: {
        sourceId: 'source',
        projectId: 'project',
        repoId: '44',
        repository: 'o/r',
        branch: 'main',
      },
      input: {
        sourceProjectId: 'project',
        externalRequirementId: '1',
        revision: 'v1',
        deliveryKey: 'key',
        title: 'A',
        body: 'source',
        sourceUrl: 'https://github.com/o/r/issues/1',
      },
      state: 'blocked' as const,
      resumeAt: 'writing_wiki' as const,
      revision: 1,
      attempts: 1,
      evidence: { wikiConflict: conflict.candidateId },
      nextAt: 0,
    }
    records.save(task)
    wiki.linkConflict('44', conflict.candidateId, task.id)
    evaluations.saveCandidate(
      Candidate.parse({
        ...makeEvaluationFixture().candidate,
        repoId: '44',
        pageId: id,
        taskId: task.id,
        candidateId: 'automatic-1',
      }),
    )
    records.put('evaluation-conflict-candidates:44', conflict.candidateId, {
      candidateId: 'automatic-1',
      taskId: task.id,
    })
    const request = {
      repoId: '44',
      candidateId: conflict.candidateId,
      operationId: 'admin-1',
      expectedDigest: original.digest,
      decision: {
        kind: 'merge' as const,
        text: '# A\n\nSelected merged body\n',
      },
    }
    expect(
      await queueEvaluatedResolution(request, { wiki, evaluations }),
    ).toEqual({ taskId: task.id, state: 'queued' })
    expect(records.task(task.id)?.state).toBe('writing_wiki')
    expect(records.task(task.id)?.evidence.evaluatedResolution).toBe('admin-1')
    expect((await wiki.read(id))?.digest).toBe(original.digest)
    expect(
      await queueEvaluatedResolution(request, { wiki, evaluations }),
    ).toEqual({ taskId: task.id, state: 'queued' })
    await expect(
      queueEvaluatedResolution(
        { ...request, decision: { kind: 'merge', text: 'Different body' } },
        { wiki, evaluations },
      ),
    ).rejects.toThrow()
    await expect(
      queueEvaluatedResolution(
        { ...request, operationId: 'admin-2' },
        { wiki, evaluations },
      ),
    ).rejects.toThrow()
    const selection = evaluations.readChunked(
      'evaluation-resolutions:44',
      'admin-1',
      z.object({ selectedText: z.string() }),
    )
    expect(selection?.selectedText).toContain('Selected merged body')
  } finally {
    await wiki.close()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
})
