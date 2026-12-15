import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
import { z } from 'zod'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createLoopHost } from './fixtures/requirement-loop-host.mjs'
import { judgeResponse, judgeInput } from './fixtures/evaluation-response.mjs'
import cases from './fixtures/evaluation-cases.json'
import example from '../config.example.json'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import { createActiveEvidenceTools } from './helpers/active-evaluation.ts'
import { createEvidenceHandles } from '../src/evaluation/evidence-tools.ts'
import { ConfigSchema } from '../src/config.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { EvaluationService } from '../src/evaluation/service.ts'
import { createJudge } from '../src/evaluation/judge.ts'
import { Candidate, EvaluationInput } from '../src/evaluation/types.ts'
import { digest } from '../src/ids.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { ProjectCatalog } from '../src/wiki/layout.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'
import { WikiTasks } from '../src/wiki/kb-tasks.ts'
import { archive } from '../src/wiki/project.ts'
import { createStages } from '../src/stages.ts'
import { GitHubApi } from '../src/github/api.ts'
import { runChild } from '../src/dsh-agents.ts'
import { startImport } from '../src/wiki/init.ts'
import { createRunner } from '../src/runner.ts'

test.each(cases)(
  'real Judge produces the prespecified gate outcome for $id',
  async (fixture) => {
    const root = await mkdtemp(join(tmpdir(), 'lylflow-evaluation-case-'))
    const { ctx } = await createLoopHost(root, async (options) => {
      const assessment = judgeResponse(options, fixture)
      if (!assessment)
        throw Error(
          'Evaluation case fixture received a non-Judge model request',
        )
      return assessment
    })
    const records = new SqliteStore(':memory:')
    const f = makeEvaluationFixture()
    try {
      const ref = {
        ...f.candidate.sourceRefs[0]!,
        digest: digest(fixture.source),
      }
      const candidate = Candidate.parse({
        ...f.candidate,
        body: fixture.candidate,
        sourceRefs: [ref],
        expectedDigest:
          fixture.previous === null ? null : digest(fixture.previous),
        expectedGeneration: fixture.previous === null ? null : 1,
      })
      const input = EvaluationInput.parse({
        ...f.input,
        candidate,
        sources: [{ ref, body: fixture.source }],
        previous:
          fixture.previous === null
            ? null
            : {
                ...f.input.previous!,
                body: fixture.previous,
                digest: digest(fixture.previous),
              },
      })
      const config = ConfigSchema.parse({ ...example, agentPreset: 'fixture' })
      input.evidenceHandles = createEvidenceHandles(input, config)
      const store = new EvaluationStore(records, config.evaluation)
      store.saveCandidate(candidate)
      const report = await new EvaluationService(
        store,
        config.evaluation,
        createJudge(ctx, config, root),
        createActiveEvidenceTools,
      ).evaluate(input, new AbortController().signal)
      expect(report.decision.kind).toBe(fixture.expectedDecision)
      for (const reason of fixture.expectedReasons)
        expect(report.decision.reasons.join(' ')).toContain(reason)
      if (fixture.expectedDecision === 'rejected')
        expect(
          store.candidate(candidate.repoId, candidate.candidateId),
        ).toBeUndefined()
      else {
        expect(report.ruleFacts.toolAccuracy.score).toBe(0)
        expect(report.decision.annotations.join(' ')).toContain('toolAccuracy')
        expect(report.decision.annotations.join(' ')).toContain(
          'retrievalQuality',
        )
      }
      expect(ctx.agents.list()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
      records.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30000,
)

test.each(['middle', 'all'])(
  'initialization processes all three configured documents when %s candidates are rejected',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'lylflow-evaluation-init-'))
    const checkout = join(root, 'repo')
    await mkdir(checkout)
    function git(...args: string[]) {
      return execFileSync('git', args, {
        cwd: checkout,
        encoding: 'utf8',
      }).trim()
    }
    git('init', '-b', 'main')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    const documents = ['one.md', 'two.md', 'three.md']
    for (const [index, document] of documents.entries())
      await writeFile(
        join(checkout, document),
        '# Document ' + (index + 1) + '\n',
      )
    git('add', ...documents)
    git('commit', '-m', 'Fixture documents')
    const commit = git('rev-parse', 'HEAD')
    const assessed: string[] = []
    const runs = new Set<string>()
    const { ctx } = await createLoopHost(root, async (options) => {
      const input = judgeInput(options)
      if (!input) return { summary: 'Knowledge from the supplied document' }
      const source = input.sources[0].body
      if (!runs.has(input.runId)) {
        assessed.push(source)
        runs.add(input.runId)
      }
      return judgeResponse(options, {
        scores: {
          resultQuality:
            mode === 'all' || source.includes('Document 2') ? 89 : 90,
        },
      })
    })
    const records = new SqliteStore(':memory:')
    const config = ConfigSchema.parse({
      ...example,
      agentPreset: 'fixture',
      dataRoot: join(root, 'data'),
      wikiRoot: join(root, 'wiki'),
      repositories: [
        {
          ...example.repositories[0],
          repoId: '44',
          localPath: checkout,
          documents,
        },
      ],
    })
    const wiki = new Wiki(
      config.wikiRoot,
      records,
      { maxBytes: 16384, pageSize: 8, exclusive: true },
      new ProjectCatalog(config.dataRoot, config.wikiRoot, records),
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
      { maxRows: 8, maxBytes: records.maxRecordBytes, dimensions: 2, topK: 4 },
    )
    try {
      const stages = createStages(
        ctx,
        config,
        records,
        new GitHubApi('http://127.0.0.1', async () => 'fixture', 4096),
        wiki,
        index,
        async () => 'fixture',
      )
      const id = await startImport(records, '44', config.repositories[0]!)
      const task = records.task(id)!
      task.evidence.importCommit = commit
      records.save(task)
      const result = await stages.writing_wiki!(
        task,
        new AbortController().signal,
      )
      expect(result.kind).toBe('advance')
      expect(assessed).toEqual([
        '# Document 1\n',
        '# Document 2\n',
        '# Document 3\n',
      ])
      expect(records.task(id)!.evidence.importProgress).toMatchObject({
        nextIndex: 3,
        documents,
        commit,
      })
      expect(wiki.listPage('44', '', 8).items).toHaveLength(
        mode === 'all' ? 0 : 2,
      )
      expect(
        await wiki.read('projects/repo-44/sources/' + digest('two.md')),
      ).toBeNull()
      if (mode === 'middle')
        expect(
          await wiki.read('projects/repo-44/sources/' + digest('three.md')),
        ).not.toBeNull()
      const outcomes = records
        .page('evaluation-results:44:' + id, '', 8, records.maxRecordBytes)
        .map(
          (row) => z.object({ outcome: z.string() }).parse(row.value).outcome,
        )
      expect(outcomes).toHaveLength(3)
      expect(outcomes.filter((outcome) => outcome === 'rejected')).toHaveLength(
        mode === 'all' ? 3 : 1,
      )
    } finally {
      await ctx.fiber.dispose()
      await wiki.close()
      records.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30000,
)

test('three infrastructure attempts reuse one compiled candidate and block without quality rejection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-evaluation-retries-'))
  const checkout = join(root, 'repo')
  await mkdir(checkout)
  await writeFile(join(checkout, 'README.md'), '# Fixture\n')
  let compilations = 0
  let judgments = 0
  const { ctx } = await createLoopHost(root, async (options) => {
    if (judgeInput(options)) {
      judgments++
      throw Error('Fixture provider outage')
    }
    compilations++
    return { summary: 'Compiled once before the independent Judge' }
  })
  const records = new SqliteStore(':memory:')
  const config = ConfigSchema.parse({
    ...example,
    agentPreset: 'fixture',
    dataRoot: join(root, 'data'),
    wikiRoot: join(root, 'wiki'),
    repositories: [
      { ...example.repositories[0], repoId: '44', localPath: checkout },
    ],
  })
  const wiki = new Wiki(
    config.wikiRoot,
    records,
    { maxBytes: 16384, pageSize: 8, exclusive: true },
    new ProjectCatalog(config.dataRoot, config.wikiRoot, records),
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
    { maxRows: 8, maxBytes: records.maxRecordBytes, dimensions: 2, topK: 4 },
  )
  const stages = createStages(
    ctx,
    config,
    records,
    new GitHubApi('http://127.0.0.1', async () => 'fixture', 4096),
    wiki,
    index,
    async () => 'fixture',
  )
  const runner = createRunner(records, stages, {
    maxStages: 1,
    pollMs: 60000,
    repairLimit: 0,
    evaluationRetries: 2,
  })
  try {
    const source = 'Persistent source evidence'
    await archive(config.wikiRoot, '44', 'uploads/retry.md', source)
    const id = new WikiTasks(records, config).submit('44', 'retry', {
      kind: 'upload',
      rawPath: 'uploads/retry.md',
      sourceDigest: digest(source),
    })
    for (let attempt = 0; attempt < 3; attempt++) {
      const task = records.task(id)!
      records.save({ ...task, nextAt: 0 })
      runner.wake()
      await runner.idle()
    }
    expect(compilations).toBe(1)
    expect(judgments).toBe(3)
    expect(records.task(id)).toMatchObject({
      state: 'blocked',
      resumeAt: 'writing_wiki',
      attempts: 0,
      evidence: { evaluationRetry: { attempts: 3 } },
    })
    expect(records.count('evaluation-reports:44')).toBe(0)
    expect(wiki.listPage('44', '', 8).items).toEqual([])
    expect(
      await readFile(
        join(
          config.wikiRoot,
          'projects',
          'repo-44',
          'raw',
          'uploads',
          'retry.md',
        ),
        'utf8',
      ),
    ).toBe(source)
    expect(ctx.agents.list()).toEqual([])
  } finally {
    await runner.close()
    await ctx.fiber.dispose()
    await wiki.close()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

test('accepted low-process knowledge reaches later real AgentLoop requests and rejected knowledge does not replace it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-evaluation-loop-'))
  const checkout = join(root, 'repo')
  await mkdir(checkout)
  await writeFile(join(checkout, 'README.md'), '# Fixture\n')
  let active = {
    ...cases[0]!,
    candidate: 'retained-knowledge-A: Writes persist before acknowledgement.',
  }
  let compileTurn = 0
  const { ctx, requests } = await createLoopHost(root, async (options) => {
    const assessment = judgeResponse(options, active)
    if (assessment) return assessment
    if (
      JSON.stringify(options.messages).includes(
        'Compile a Wiki page using these rules.',
      )
    ) {
      if (compileTurn++ === 0)
        return { __tool: 'read_code_structure', args: { path: '.' } }
      return { summary: active.candidate }
    }
    return { summary: 'Observed retained project knowledge' }
  })
  const records = new SqliteStore(':memory:')
  const config = ConfigSchema.parse({
    ...example,
    agentPreset: 'fixture',
    dataRoot: join(root, 'data'),
    wikiRoot: join(root, 'wiki'),
    repositories: [
      {
        ...example.repositories[0],
        repoId: '44',
        projectId: '44',
        localPath: checkout,
      },
    ],
  })
  const wiki = new Wiki(
    config.wikiRoot,
    records,
    { maxBytes: 16384, pageSize: 8, exclusive: true },
    new ProjectCatalog(config.dataRoot, config.wikiRoot, records),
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
    { maxRows: 8, maxBytes: records.maxRecordBytes, dimensions: 2, topK: 4 },
  )
  const stages = createStages(
    ctx,
    config,
    records,
    new GitHubApi('http://127.0.0.1', async () => 'fixture', 4096),
    wiki,
    index,
    async () => 'fixture',
  )
  const signal = new AbortController().signal
  async function upload(name: string) {
    const source = active.source + '\n' + active.candidate
    const path = 'uploads/' + name + '.md'
    await archive(config.wikiRoot, '44', path, source)
    const id = new WikiTasks(records, config).submit('44', name, {
      kind: 'upload',
      rawPath: path,
      sourceDigest: digest(source),
    })
    const task = records.task(id)!
    compileTurn = 0
    const result = await stages.writing_wiki!(task, signal)
    expect(result.kind).toBe('advance')
    if (result.kind !== 'advance') throw Error('Fixture upload did not advance')
    const pageIds = z.array(z.string()).parse(result.evidence?.pages)
    const outcomes = records.page(
      'evaluation-results:44:' + id,
      '',
      8,
      records.maxRecordBytes,
    )
    expect(outcomes).toHaveLength(1)
    const reportId = z
      .object({ reportId: z.string() })
      .parse(outcomes[0]!.value).reportId
    const report = wiki.admission!.store.report('44', reportId)!
    return { id, pageIds, report, source, path }
  }
  async function requestKnowledge(label: string) {
    const pages = await index.search('44', label, signal)
    const before = requests.length
    const parent = await ctx.agents.create({
      sessionId: SessionId('author-' + label),
      agentOptions: { provider: 'fixture', model: 'fixture' },
      meta: { cwd: checkout, agentPreset: 'fixture' },
    })
    try {
      await runChild(
        ctx,
        parent.agent,
        checkout,
        'planning',
        label + '\nActual retrieved Wiki\n' + JSON.stringify(pages),
        {
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary'],
          additionalProperties: false,
        },
        config,
        config.repositories[0]!.checks,
        signal,
      )
    } finally {
      await parent.dispose()
    }
    return JSON.stringify(requests.slice(before))
  }
  try {
    const accepted = await upload('accepted-A')
    expect(accepted.report.decision.kind).toBe('accepted_with_annotations')
    expect(accepted.report.ruleFacts.toolAccuracy.score).toBe(0)
    expect(accepted.pageIds).toHaveLength(1)
    expect(await index.index('44', accepted.pageIds[0]!, signal)).toBe(true)
    expect(await requestKnowledge('B')).toContain('retained-knowledge-A')
    active = {
      ...cases[1]!,
      candidate:
        'discarded-knowledge-C: Acknowledgement occurs before storage completes.',
    }
    const rejected = await upload('rejected-C')
    expect(rejected.report.decision.kind).toBe('rejected')
    expect(rejected.pageIds).toEqual([])
    expect(wiki.listPage('44', '', 8).items).toHaveLength(1)
    expect(
      records.page('vectors:44', '', 8, records.maxRecordBytes),
    ).toHaveLength(1)
    expect(
      await readFile(
        join(config.wikiRoot, 'projects', 'repo-44', 'raw', rejected.path),
        'utf8',
      ),
    ).toBe(rejected.source)
    const later = await requestKnowledge('D')
    expect(later).toContain('retained-knowledge-A')
    expect(later).not.toContain('discarded-knowledge-C')
    expect(ctx.agents.list()).toEqual([])
  } finally {
    await ctx.fiber.dispose()
    await wiki.close()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
