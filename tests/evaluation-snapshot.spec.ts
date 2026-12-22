import { expect, test } from 'vitest'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Task } from '../src/store.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import { Wiki } from '../src/wiki/provider.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { EvaluationAdmission } from '../src/evaluation/admission.ts'
import { prepareSnapshotEvaluation } from '../src/evaluation/snapshot.ts'
import { compileDisclosure } from '../src/wiki/disclosure.ts'
import { WikiSnapshots } from '../src/wiki/snapshots.ts'
import { digest } from '../src/ids.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import { Git } from '../src/git.ts'
import { compileRepositoryWiki } from '../src/wiki/compiler.ts'
import {
  queueEvaluatedResolution,
  createConflictEvaluator,
} from '../src/evaluation/conflicts.ts'
import { z } from 'zod'
import type { CommandPort } from '../src/verify.ts'
import { createTaskEvidenceTools } from '../src/evaluation/evidence-tools.ts'
import { createActiveJudge } from './helpers/active-evaluation.ts'

function gitPort(): CommandPort {
  return {
    async run(argv, cwd) {
      const text = execFileSync(argv[0]!, argv.slice(1), {
        cwd,
        encoding: 'utf8',
      })
      return { code: 0, empty: true, lossy: false, text, stdout: text }
    },
  }
}

test(
  'progressive generation cannot publish a rejected page or bypass admission',
  () => generation(false),
  30000,
)
test(
  'replaying accepted pages preserves the failed candidate retry count',
  () => generation(true),
  30000,
)

async function generation(retry: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'judge-snapshot-')),
    records = new SqliteStore(':memory:')
  const config = ConfigSchema.parse({
    ...example,
    wikiRoot: root,
    dataRoot: join(root, 'data'),
    repositories: [{ ...example.repositories[0], localPath: root }],
  })
  const evaluations = new EvaluationStore(records, config.evaluation)
  const commandPort = gitPort()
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
          task: { id: input.candidate.taskId, target: config.repositories[0]! },
          config,
          wiki,
          index,
          store: evaluations,
          commandPort,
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
  const text = 'export const value = 1\n'
  const manifest = {
    version: 1 as const,
    repoId: '123456',
    overviewPage: 'concepts/project-overview' as const,
    modules: [
      { id: 'storage', title: 'Storage', sources: ['src/store.ts'], tests: [] },
    ],
    exclude: [],
  }
  const command = (args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  command(['init', '--quiet'])
  command(['config', 'core.autocrlf', 'false'])
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src/store.ts'), text)
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest))
  command(['add', 'src/store.ts', 'manifest.json'])
  command([
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'source',
  ])
  const commit = command(['rev-parse', 'HEAD']).trim()
  const input = {
    manifest,
    commit,
    manifestSource: { path: 'manifest.json', text: JSON.stringify(manifest) },
    files: [
      {
        ref: {
          repoId: '123456',
          commit,
          path: 'src/store.ts',
          startLine: 1,
          endLine: 1,
          contentDigest: digest(text),
        },
        text,
      },
    ],
  }
  const pages = compileDisclosure(input, config.wikiDisclosure)
  const task = Task.parse({
    id: 'snapshot-task',
    target: { ...example.repositories[0], repoId: '123456' },
    input: {
      sourceProjectId: 'x',
      externalRequirementId: 'x',
      revision: commit,
      deliveryKey: 'x',
      title: 'Wiki generation',
      body: '',
      sourceUrl: 'https://github.com/a/b',
    },
    state: 'writing_wiki',
    revision: 0,
    attempts: 0,
    evidence: { importCommit: commit },
    nextAt: 0,
  })
  let rejected = false
  const judge = createActiveJudge(
    makeEvaluationFixture().judge,
    (evidence: import('../src/evaluation/types.ts').EvaluationInput) => {
      const value = makeEvaluationFixture().assessment
      for (const dimension of Object.values(value.dimensions))
        dimension.evidenceIds = evidence.sources.map((source) => source.ref.id)
      value.toolCalls = []
      value.change.evidenceIds = evidence.sources.map((source) => source.ref.id)
      if (rejected && evidence.candidate.pageId.includes('/sources/'))
        value.dimensions.resultQuality = {
          status: 'scored' as const,
          score: 89,
          reason: 'Unsupported body',
          evidenceIds: evidence.sources.map((source) => source.ref.id),
        }
      return value
    },
  )
  try {
    if (retry) {
      records.save(task)
      const failing: typeof judge = {
        identity: judge.identity,
        async assess(input, runtime, signal) {
          if (input.candidate.pageId.includes('/components/'))
            throw new Error('Second page service outage')
          return judge.assess(input, runtime, signal)
        },
      }
      for (let attempts = 1; attempts <= 3; attempts++) {
        const restored = records.task(task.id)!
        await expect(
          prepareSnapshotEvaluation(
            input,
            pages,
            {
              task: restored,
              config,
              wiki,
              index,
              evaluations,
              judge: failing,
              commandPort,
            },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_RETRY' })
        expect(restored.evidence.evaluationRetry).toMatchObject({ attempts })
        records.save(restored)
      }
      return
    }
    const snapshots = new WikiSnapshots(wiki, config.wikiDisclosure)
    await expect(
      snapshots.publish('123456', commit, pages, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_ADMISSION' })
    rejected = true
    const plan = await prepareSnapshotEvaluation(
      input,
      pages,
      { task, config, wiki, index, evaluations, judge, commandPort },
      new AbortController().signal,
    )
    expect(plan.rejected).toBe(true)
    expect(wiki.listPage('123456', '').items).toEqual([])
    expect(snapshots.active('123456')).toBeUndefined()
    expect(records.count('wiki-snapshots')).toBe(0)
    rejected = false
    const accepted = await prepareSnapshotEvaluation(
      input,
      pages,
      {
        task: {
          ...task,
          id: 'snapshot-task-2',
          evidence: { importCommit: commit },
        },
        config,
        wiki,
        index,
        evaluations,
        judge,
        commandPort,
      },
      new AbortController().signal,
    )
    expect(accepted.rejected).toBe(false)
    const published = await snapshots.publish(
      '123456',
      commit,
      pages,
      new AbortController().signal,
      accepted.admissions,
    )
    expect(published.pages).toHaveLength(pages.length)
    for (const page of published.pages) {
      const current = (await wiki.read(page.pageId))!
      expect(
        wiki.admission?.currentReport('123456', page.pageId, current.digest, 1),
      ).toBeDefined()
    }
  } finally {
    await wiki.close()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
}

test.each(['admitted', 'rejected', 'foreign-projection'] as const)(
  'a resolved progressive conflict resumes the complete generation (%s)',
  async (outcome) => {
    const admitted = outcome === 'admitted'
    const root = await mkdtemp(join(tmpdir(), 'judge-snapshot-resume-'))
    const records = new SqliteStore(':memory:')
    const config = ConfigSchema.parse({
      ...example,
      wikiRoot: join(root, 'knowledge'),
      repositories: [{ ...example.repositories[0], localPath: root }],
    })
    const evaluations = new EvaluationStore(records, config.evaluation)
    const commandPort = gitPort()
    const wiki = new Wiki(
      config.wikiRoot,
      records,
      { maxBytes: 100000, pageSize: 10, exclusive: true },
      undefined,
      new EvaluationAdmission(
        evaluations,
        () => config.evaluation,
        (input) =>
          createTaskEvidenceTools(input, {
            task: {
              id: input.candidate.taskId,
              target: config.repositories[0]!,
            },
            config,
            wiki,
            index,
            store: evaluations,
            commandPort,
          }),
      ),
    )
    const index = new WikiIndex(
      records,
      { read: (id) => wiki.read(id, true) },
      {
        model: 'fixture',
        async embed() {
          return [1]
        },
      },
      { maxRows: 10, maxBytes: records.maxRecordBytes, dimensions: 1, topK: 1 },
    )
    const command = (args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' })
    const git = new Git(commandPort, root, config.repositories[0]!.checks)
    const signal = new AbortController().signal
    const moduleId = 'projects/repo-123456/components/storage'
    let rejectSelected = false
    const judge = createActiveJudge(
      makeEvaluationFixture().judge,
      (evidence: import('../src/evaluation/types.ts').EvaluationInput) => {
        const value = makeEvaluationFixture().assessment
        for (const dimension of Object.values(value.dimensions))
          dimension.evidenceIds = evidence.sources.map(
            (source) => source.ref.id,
          )
        value.toolCalls = []
        value.change.evidenceIds = evidence.sources.map(
          (source) => source.ref.id,
        )
        if (
          rejectSelected &&
          evidence.candidate.body.includes('Selected merged module')
        )
          value.dimensions.resultQuality = {
            status: 'scored' as const,
            score: 89,
            reason: 'Unsupported selected body',
            evidenceIds: evidence.sources.map((source) => source.ref.id),
          }
        return value
      },
    )
    function task(id: string) {
      return Task.parse({
        id,
        target: { ...example.repositories[0], repoId: '123456' },
        input: {
          sourceProjectId: 'x',
          externalRequirementId: id,
          revision: id,
          deliveryKey: id,
          title: 'Wiki generation',
          body: '',
          sourceUrl: 'https://github.com/a/b',
        },
        state: 'writing_wiki',
        revision: 0,
        attempts: 0,
        evidence: {},
        nextAt: 0,
      })
    }
    const deps = (current: Task) => {
      return {
        task: current,
        config,
        wiki,
        index,
        evaluations,
        judge,
        commandPort,
      }
    }
    try {
      command(['init', '--quiet'])
      command(['config', 'core.autocrlf', 'false'])
      await mkdir(join(root, 'src'))
      await writeFile(join(root, 'src/store.ts'), 'export const value = 1\n')
      await writeFile(
        join(root, 'manifest.json'),
        JSON.stringify({
          version: 1,
          repoId: '123456',
          overviewPage: 'concepts/project-overview',
          modules: [
            {
              id: 'storage',
              title: 'Storage',
              sources: ['src/store.ts'],
              tests: [],
            },
          ],
          exclude: [],
        }),
      )
      command(['add', 'manifest.json', 'src/store.ts'])
      command([
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'first',
      ])
      const firstCommit = command(['rev-parse', 'HEAD']).trim()
      const first = await compileRepositoryWiki(
        git,
        '123456',
        'manifest.json',
        firstCommit,
        wiki,
        config.wikiDisclosure,
        signal,
        deps(task('first')),
      )
      await wiki.write(moduleId, 'Storage', 'Human module revision')
      const human = (await wiki.read(moduleId))!
      await writeFile(join(root, 'src/store.ts'), 'export const value = 2\n')
      command(['add', 'src/store.ts'])
      command([
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'second',
      ])
      const secondCommit = command(['rev-parse', 'HEAD']).trim()
      const current = task('second')
      records.save(current)
      await expect(
        compileRepositoryWiki(
          git,
          '123456',
          'manifest.json',
          secondCommit,
          wiki,
          config.wikiDisclosure,
          signal,
          deps(current),
        ),
      ).rejects.toMatchObject({ code: 'LYLFLOW_WIKI_CONFLICT' })
      const conflict = wiki
        .conflicts('123456', '', 10)
        .items.find((item) => item.id === moduleId)!
      expect(conflict).toBeDefined()
      expect(
        new WikiSnapshots(wiki, config.wikiDisclosure).active('123456')
          ?.snapshotId,
      ).toBe(first.snapshotId)
      const selected = '# Storage\n\nSelected merged module\n'
      await queueEvaluatedResolution(
        {
          repoId: '123456',
          candidateId: conflict.candidateId,
          operationId: 'select-module',
          expectedDigest: human.digest,
          decision: { kind: 'merge', text: selected },
        },
        { wiki, evaluations },
      )
      rejectSelected = !admitted
      const resumed = records.task(current.id)!
      await createConflictEvaluator({
        ...deps(resumed),
        compile: async () => {
          throw Error('Must not compile selected content')
        },
        readSource: async () => {
          throw Error('Use fixed original input')
        },
      }).resumeEvaluatedResolution(resumed, signal)
      if (outcome === 'foreign-projection') {
        records.put('wiki-builds', '123456', {
          snapshotId: 'f'.repeat(64),
          sourceCommit: secondCommit,
          phase: 'stage',
          ownerTaskId: 'another-task',
        })
        records.put('wiki-projection', '123456', true)
      }
      if (admitted) {
        const write = wiki.writeEvaluated.bind(wiki)
        wiki.writeEvaluated = async (candidate, token, writeSignal) => {
          if (candidate.pageId.includes('/sources/'))
            throw Error('Interrupted final projection')
          return write(candidate, token, writeSignal)
        }
        await expect(
          compileRepositoryWiki(
            git,
            '123456',
            'manifest.json',
            secondCommit,
            wiki,
            config.wikiDisclosure,
            signal,
            deps(resumed),
          ),
        ).rejects.toThrow('Interrupted final projection')
        const reportsBeforeRecovery = records.count('evaluation-reports:123456')
        config.evaluation.thresholds.resultQuality = 99
        expect(
          new WikiSnapshots(wiki, config.wikiDisclosure).active('123456')
            ?.snapshotId,
        ).toBe(first.snapshotId)
        wiki.writeEvaluated = write
        const put = records.put.bind(records)
        records.put = (collection, id, value) => {
          if (collection === 'evaluation-results:123456:second')
            throw Error('Interrupted outcome checkpoint')
          put(collection, id, value)
        }
        try {
          await expect(
            compileRepositoryWiki(
              git,
              '123456',
              'manifest.json',
              secondCommit,
              wiki,
              config.wikiDisclosure,
              signal,
              deps(resumed),
            ),
          ).rejects.toThrow('Interrupted outcome checkpoint')
        } finally {
          records.put = put
        }
        delete resumed.evidence.knowledgeSummary
        expect(records.count('evaluation-reports:123456')).toBe(
          reportsBeforeRecovery,
        )
      }
      const final = await compileRepositoryWiki(
        git,
        '123456',
        'manifest.json',
        secondCommit,
        wiki,
        config.wikiDisclosure,
        signal,
        deps(resumed),
      )
      const snapshots = new WikiSnapshots(wiki, config.wikiDisclosure)
      expect(records.get('wiki-projection', '123456', z.boolean())).toBe(
        outcome === 'foreign-projection' ? true : undefined,
      )
      if (admitted) {
        expect(resumed.evidence.knowledgeSummary).toBeDefined()
        expect(final.sourceCommit).toBe(secondCommit)
        expect(snapshots.active('123456')?.snapshotId).toBe(final.snapshotId)
        expect((await snapshots.page(final.snapshotId, moduleId)).body).toBe(
          'Selected merged module',
        )
        const evidence = final.pages.find((page) => page.level === 2)!
        expect(
          (await snapshots.page(final.snapshotId, evidence.pageId)).body,
        ).toContain('value = 2')
        expect((await wiki.read(evidence.pageId))?.body).toContain('value = 2')
        expect((await wiki.read(evidence.pageId))?.body).toBe(
          `Snapshot ${final.snapshotId}; source ${secondCommit}.\n\n` +
            (await snapshots.page(final.snapshotId, evidence.pageId)).body,
        )
        expect((await wiki.read(moduleId))?.body).toContain(
          'Selected merged module',
        )
        expect((await wiki.read(moduleId))?.body).toContain(final.snapshotId)
      } else {
        expect(final.snapshotId).toBe(first.snapshotId)
        expect(snapshots.active('123456')?.snapshotId).toBe(first.snapshotId)
        expect((await wiki.read(moduleId, true))?.digest).toBe(human.digest)
        const evidence = first.pages.find((page) => page.level === 2)!
        expect(
          (await snapshots.page(first.snapshotId, evidence.pageId)).body,
        ).toContain('value = 1')
      }
    } finally {
      await wiki.close()
      records.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30000,
)
