import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SqliteStore } from '../src/sqlite-store.ts'
import { EvaluationStore } from '../src/evaluation/store.ts'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import {
  recordTrace,
  readToolTraces,
  finishTraceScope,
  beginTraceScope,
} from '../src/evaluation/trace.ts'
import { runChild } from '../src/dsh-agents.ts'
import { createLoopHost } from './fixtures/requirement-loop-host.mjs'

const config = () =>
  ConfigSchema.parse({
    ...example,
    agentPreset: 'fixture',
    implementationTools: ['fixture_edit'],
  })
const scope = {
  repoId: '44',
  taskId: 'task',
  attemptId: 'attempt-1',
  sessionId: 'session-1',
  phase: 'implementing' as const,
}

test('distinguishes absent collection from an observed execution without business calls', () => {
  const records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, config().evaluation)
  try {
    const absent = readToolTraces(store, '44', 'task')
    expect(absent.coverage.status).toBe('unavailable')
    beginTraceScope(store, scope)
    recordTrace(
      store,
      { ...scope, phase: 'judge' },
      { callId: 'judge', sequence: 1, kind: 'started', tool: 'read' },
    )
    finishTraceScope(store, scope)
    const observed = readToolTraces(store, '44', 'task')
    expect(observed.calls).toHaveLength(0)
    expect(observed.coverage.status).toBe('not_applicable')
    expect(observed.digest).not.toBe(absent.digest)
  } finally {
    records.close()
  }
})

test('deduplicates calls across pipeline and Session events and keeps attempts and unknown outcomes', () => {
  const records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, config().evaluation)
  try {
    const start = {
      callId: 'call-1',
      sequence: 1,
      kind: 'started' as const,
      tool: 'read',
      arguments: { path: 'README.md' },
    }
    recordTrace(store, scope, start)
    recordTrace(store, scope, start)
    recordTrace(store, scope, {
      callId: 'call-1',
      sequence: 2,
      kind: 'finished',
      tool: 'read',
      status: 'success',
      output: { lines: 1 },
    })
    recordTrace(
      store,
      { ...scope, attemptId: 'attempt-2', sessionId: 'session-2' },
      start,
    )
    finishTraceScope(store, {
      ...scope,
      attemptId: 'attempt-2',
      sessionId: 'session-2',
    })
    const snapshot = readToolTraces(store, '44', 'task')
    expect(snapshot.calls).toHaveLength(2)
    expect(snapshot.calls.map((call) => call.status)).toEqual([
      'success',
      'unknown',
    ])
    expect(snapshot.observed).toBe(2)
    expect(snapshot.coverage.status).toBe('partial')
    expect(readToolTraces(store, '55', 'task').calls).toHaveLength(0)
  } finally {
    records.close()
  }
})

test('redacts credentials before persistence and bounds the entire task across attempts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-trace-'))
  const path = join(root, 'trace.sqlite')
  const records = new SqliteStore(path)
  const policy = { ...config().evaluation, traceCalls: 2, traceBytes: 4096 }
  const store = new EvaluationStore(records, policy)
  try {
    recordTrace(store, scope, {
      callId: 'a',
      sequence: 1,
      kind: 'started',
      tool: 'pwsh',
      arguments: {
        token: 'secret-token-unique',
        command:
          'curl -H "Authorization: Bearer secret-command-unique" https://a',
      },
    })
    recordTrace(store, scope, {
      callId: 'a',
      sequence: 2,
      kind: 'finished',
      tool: 'pwsh',
      status: 'error',
      output: 'password=secret-output-unique ' + 'x'.repeat(20000),
    })
    for (let i = 0; i < 4; i++)
      recordTrace(
        store,
        { ...scope, attemptId: 'attempt-2' },
        {
          callId: 'b' + i,
          sequence: 3 + i,
          kind: 'started',
          tool: 'read',
          arguments: {},
        },
      )
    const snapshot = readToolTraces(store, '44', 'task')
    expect(snapshot.calls).toHaveLength(2)
    expect(snapshot.dropped).toBe(3)
    expect(snapshot.truncated).toBeGreaterThan(0)
    expect(snapshot.bytes).toBeLessThanOrEqual(policy.traceBytes)
    records.close()
    const database = await readFile(path)
    const encoded =
      database.toString() +
      (await readFile(path + '-wal').catch(() => Buffer.alloc(0))).toString()
    expect(encoded).not.toContain('secret-token-unique')
    expect(encoded).not.toContain('secret-command-unique')
    expect(encoded).not.toContain('secret-output-unique')
  } finally {
    try {
      records.close()
    } catch (error) {
      /* Already closed before inspecting the durable database. */
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('real child captures inherited implementation tools and repository tools, excludes structured output and releases listeners', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-trace-loop-'))
  await writeFile(join(root, 'README.md'), '# Project\n')
  let turn = 0
  const { ctx } = await createLoopHost(root, async () => {
    turn++
    if (turn === 1) return { __tool: 'read_code_structure', args: {} }
    if (turn === 2)
      return { __tool: 'fixture_edit', args: { path: 'result.txt' } }
    if (turn === 3)
      return { __tool: 'read_code_structure', args: { path: '../outside' } }
    return { summary: 'done' }
  })
  const records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, config().evaluation)
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'fixture_edit',
        description: 'Write a fixture file in the assigned checkout.',
        parameters: { path: { type: 'string', required: true } },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(args) {
          await writeFile(join(root, args.path), 'edited')
          return 'edited'
        },
      }),
    ),
  )
  try {
    const parent = await ctx.agents.create({
      sessionId: SessionId('parent'),
      agentOptions: { provider: 'fixture', model: 'fixture' },
      meta: { cwd: root, agentPreset: 'fixture' },
    })
    await runChild(
      ctx,
      parent.agent,
      root,
      'implementing',
      'Exercise the registered tools.',
      {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
        additionalProperties: false,
      },
      config(),
      config().repositories[0]!.checks,
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      {
        repoId: '44',
        taskId: 'task',
        attemptId: 'attempt-1',
        phase: 'implementing',
        store,
      },
    )
    const snapshot = readToolTraces(store, '44', 'task')
    expect(snapshot.calls.map((call) => call.tool)).toEqual([
      'read_code_structure',
      'fixture_edit',
      'read_code_structure',
    ])
    expect(snapshot.calls.map((call) => call.status)).toEqual([
      'success',
      'success',
      'error',
    ])
    expect(await readFile(join(root, 'result.txt'), 'utf8')).toBe('edited')
    const digest = snapshot.digest
    await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: 'after-dispose',
          name: 'fixture_edit',
          arguments: JSON.stringify({ path: 'after.txt' }),
        },
      ],
      agent: parent.agent,
      signal: new AbortController().signal,
    })
    expect(readToolTraces(store, '44', 'task').digest).toBe(digest)
    await parent.dispose()
  } finally {
    await ctx.fiber.dispose()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

test('real cancellation retains an unknown tool outcome and detaches after child settlement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-trace-cancel-'))
  await writeFile(join(root, 'README.md'), '# Project\n')
  const { ctx } = await createLoopHost(root, async () => ({
    __tool: 'fixture_edit',
    args: { path: 'cancel.txt' },
  }))
  let started!: () => void
  const entered = new Promise<void>((resolve) => {
    started = resolve
  })
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'fixture_edit',
        description: 'Wait for caller cancellation.',
        parameters: { path: { type: 'string', required: true } },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(_args, exec) {
          started()
          await new Promise<void>((_resolve, reject) => {
            if (exec.signal.aborted) reject(exec.signal.reason)
            else
              exec.signal.addEventListener(
                'abort',
                () => reject(exec.signal.reason),
                { once: true },
              )
          })
          return 'unreachable'
        },
      }),
    ),
  )
  const records = new SqliteStore(':memory:')
  const store = new EvaluationStore(records, config().evaluation)
  try {
    const parent = await ctx.agents.create({
      sessionId: SessionId('parent'),
      agentOptions: { provider: 'fixture', model: 'fixture' },
      meta: { cwd: root, agentPreset: 'fixture' },
    })
    const abort = new AbortController()
    const child = runChild(
      ctx,
      parent.agent,
      root,
      'implementing',
      'Wait for cancellation.',
      {
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
        additionalProperties: false,
      },
      config(),
      config().repositories[0]!.checks,
      abort.signal,
      undefined,
      undefined,
      undefined,
      {
        repoId: '44',
        taskId: 'task',
        attemptId: 'attempt-1',
        phase: 'implementing',
        store,
      },
    )
    const outcome = expect(child).rejects.toThrow()
    await entered
    abort.abort(new Error('Fixture cancellation'))
    await outcome
    const snapshot = readToolTraces(store, '44', 'task')
    expect(snapshot.calls).toHaveLength(1)
    expect(snapshot.calls[0]!.status).toBe('unknown')
    expect(snapshot.coverage.status).toBe('partial')
    await parent.dispose()
  } finally {
    await ctx.fiber.dispose()
    records.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
