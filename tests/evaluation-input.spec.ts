import { expect, test } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import { SqliteStore } from '../src/sqlite-store.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { buildEvaluationInput } from '../src/evaluation/input.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'
import { makeEvaluationFixture } from './helpers/evaluation.ts'
import { recordTrace } from '../src/evaluation/trace.ts'

test('input preserves complete required evidence and refuses oversized content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'judge-input-'))
  const records = new SqliteStore(':memory:'),
    f = makeEvaluationFixture()
  const config = ConfigSchema.parse({ ...example, wikiRoot: root })
  const store = new EvaluationStore(records, config.evaluation)
  const wiki = new Wiki(root, records, {
    maxBytes: 100000,
    pageSize: 10,
    exclusive: true,
  })
  const index = new WikiIndex(
    records,
    wiki,
    {
      model: 'test',
      async embed() {
        return [1]
      },
    },
    { maxRows: 10, maxBytes: records.maxRecordBytes, dimensions: 1, topK: 4 },
  )
  const task = {
    id: f.candidate.taskId,
    evidence: { baseSha: 'fixed-sha' },
    target: { repoId: f.candidate.repoId },
  } as never
  try {
    const input = await buildEvaluationInput(
      f.candidate,
      {
        task,
        wiki,
        index,
        store,
        config,
        async readSource() {
          return f.input.sources[0]!.body
        },
      },
      new AbortController().signal,
    )
    expect(input.sources).toEqual(f.input.sources)
    expect(input.baselineSha).toBe('fixed-sha')
    expect(input.coverage.toolTrace.status).toBe('unavailable')
    await expect(
      buildEvaluationInput(
        { ...f.candidate, body: 'x'.repeat(config.evaluation.inputBytes + 1) },
        {
          task,
          wiki,
          index,
          store,
          config,
          async readSource() {
            return 'source'
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'LYLFLOW_EVALUATION_INPUT_LIMIT' })
    await expect(
      buildEvaluationInput(
        f.candidate,
        {
          task,
          wiki,
          index,
          store,
          config,
          async readSource() {
            throw new Error('source IO')
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('source IO')
    config.evaluation.inputBytes = 12000
    for (let sequence = 0; sequence < 100; sequence++)
      recordTrace(
        store,
        {
          repoId: f.candidate.repoId,
          taskId: f.candidate.taskId,
          attemptId: 'attempt',
          sessionId: 'child',
          phase: 'implementing',
        },
        {
          callId: 'call-' + sequence,
          sequence,
          kind: 'finished',
          tool: 'read',
          arguments: { path: 'src/storage.ts' },
          status: 'success',
          output: { lines: 50 },
        },
      )
    const bounded = await buildEvaluationInput(
      f.candidate,
      {
        task,
        wiki,
        index,
        store,
        config,
        async readSource() {
          return f.input.sources[0]!.body
        },
      },
      new AbortController().signal,
    )
    expect(bounded.sources).toEqual(f.input.sources)
    expect(bounded.toolTraceIds).toHaveLength(100)
    expect(bounded.evidenceRecords.length).toBeLessThan(100)
    expect(bounded.coverage.toolTrace.status).toBe('partial')
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(
      config.evaluation.inputBytes,
    )
  } finally {
    await wiki.close()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
})
