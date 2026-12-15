import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { SqliteStore } from '../src/sqlite-store.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { EvaluationAdmission } from '../src/evaluation/admission.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'
import { compileWikiPage } from '../src/wiki/compile.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import { Task } from '../src/store.ts'
import { archive } from '../src/wiki/project.ts'
import { createTaskEvidenceTools } from '../src/evaluation/evidence-tools.ts'
import { createActiveJudge } from './helpers/active-evaluation.ts'

test.each([20, 100])(
  'good content with tool score %i is admitted; rejected content never changes it',
  async (toolScore) => {
    const root = await mkdtemp(join(tmpdir(), 'judge-compile-'))
    const config = ConfigSchema.parse({ ...example, wikiRoot: root }),
      records = new SqliteStore(':memory:')
    const evaluations = new EvaluationStore(records, config.evaluation)
    const wiki = new Wiki(
      root,
      records,
      { maxBytes: 100000, pageSize: 10, exclusive: true },
      undefined,
      new EvaluationAdmission(
        evaluations,
        () => config.evaluation,
        (input) =>
          createTaskEvidenceTools(input, {
            task,
            config,
            wiki,
            index,
            store: evaluations,
          }),
      ),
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
      { maxRows: 10, maxBytes: records.maxRecordBytes, dimensions: 1, topK: 1 },
    )
    const f = makeEvaluationFixture()
    const task = Task.parse({
      id: 'task-1',
      target: { ...example.repositories[0], repoId: '123456' },
      input: {
        sourceProjectId: 'fixture',
        externalRequirementId: '1',
        revision: '1',
        deliveryKey: '1',
        title: 'Storage',
        body: 'source',
        sourceUrl: 'https://github.com/a/b',
      },
      state: 'writing_wiki',
      revision: 0,
      attempts: 0,
      evidence: {},
      nextAt: 0,
    })
    let resultScore = 95
    const compile = vi.fn(async () => 'Supported candidate')
    const deps = {
      wiki,
      index,
      evaluations,
      config,
      compile,
      async readSource() {
        return 'source'
      },
      judge: createActiveJudge(
        f.judge,
        (input: import('../src/evaluation/types.ts').EvaluationInput) => {
          const assessment = structuredClone(f.assessment)
          for (const key of Object.keys(
            assessment.dimensions,
          ) as (keyof typeof assessment.dimensions)[])
            assessment.dimensions[key].evidenceIds = [input.sources[0]!.ref.id]
          assessment.change.evidenceIds = [input.sources[0]!.ref.id]
          assessment.toolCalls = []
          assessment.dimensions.toolAccuracy = {
            status: 'scored' as const,
            score: toolScore,
            reason: 'Observed process quality',
            evidenceIds: [],
          }
          assessment.dimensions.resultQuality = {
            status: 'scored' as const,
            score: resultScore,
            reason: 'Content support',
            evidenceIds: [input.sources[0]!.ref.id],
          }
          return assessment
        },
      ),
    }
    try {
      await archive(root, task.target.repoId, 'source.md', 'source')
      await archive(root, task.target.repoId, 'new.md', 'new source')
      const first = await compileWikiPage(
        {
          task,
          source: 'raw/source.md',
          body: 'source',
          path: 'concepts/storage',
        },
        deps,
        new AbortController().signal,
      )
      expect(first.outcome).not.toBe('rejected')
      const old = await wiki.read(first.pageId)
      resultScore = 89
      const nextTask = { ...task, id: 'task-2' }
      const second = await compileWikiPage(
        {
          task: nextTask,
          source: 'raw/new.md',
          body: 'new source',
          path: 'concepts/storage',
        },
        deps,
        new AbortController().signal,
      )
      expect(second.outcome).toBe('rejected')
      expect((await wiki.read(first.pageId))?.digest).toBe(old?.digest)
      const replay = await compileWikiPage(
        {
          task: nextTask,
          source: 'raw/new.md',
          body: 'new source',
          path: 'concepts/storage',
        },
        deps,
        new AbortController().signal,
      )
      expect(replay).toEqual(second)
      expect(compile).toHaveBeenCalledTimes(2)
      expect(
        evaluations.candidate(task.target.repoId, second.candidateId),
      ).toBeUndefined()
    } finally {
      await wiki.close()
      records.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)
