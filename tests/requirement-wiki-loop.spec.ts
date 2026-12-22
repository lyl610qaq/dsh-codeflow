import { fork } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { expect, test } from 'vitest'
import example from '../config.example.json'

async function start(config: string) {
  const child = fork(
    fileURLToPath(
      new URL('./fixtures/requirement-loop-host.mjs', import.meta.url),
    ),
    [config],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  )
  let output = ''
  child.stdout!.on('data', (chunk) => {
    output += chunk
  })
  child.stderr!.on('data', (chunk) => {
    output += chunk
  })
  const messages: Record<string, any>[] = []
  const waiters = new Set<() => void>()
  child.on('message', (message) => {
    messages.push(message as Record<string, any>)
    for (const wake of waiters) wake()
  })
  child.on('exit', () => {
    for (const wake of waiters) wake()
  })
  function wait(
    predicate: (message: Record<string, any>) => boolean,
    failBlocked = false,
  ): Promise<Record<string, any>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        reject(
          Error(
            'Fixture timed out\n' +
              output +
              '\n' +
              JSON.stringify(messages.slice(-5)),
          ),
        )
      }, 30000)
      function cleanup() {
        clearTimeout(timer)
        waiters.delete(check)
      }
      function check() {
        const message = messages.find(predicate)
        if (message) {
          cleanup()
          resolve(message)
        } else if (
          failBlocked &&
          messages.some(
            (message) =>
              message.type === 'task' && message.task.state === 'blocked',
          )
        ) {
          cleanup()
          reject(
            Error(
              'Unexpected blocked task\n' +
                JSON.stringify(
                  messages
                    .filter((message) => message.type === 'task')
                    .map((message) => ({
                      state: message.task.state,
                      error: message.task.error,
                    })),
                ) +
                '\n' +
                output,
            ),
          )
        } else if (child.exitCode !== null || child.signalCode !== null) {
          cleanup()
          reject(Error('Fixture exited\n' + output))
        }
      }
      waiters.add(check)
      check()
    })
  }
  let seq = 0
  async function rpc(kind: string, args = {}) {
    const id = ++seq
    child.send({ kind, id, ...args })
    const reply = await wait((message) => message.reply === id)
    if (reply.error) throw Error(reply.error)
    return reply.value
  }
  let ready
  try {
    ready = await wait((message) => message.type === 'ready')
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit')
      child.kill('SIGKILL')
      await exit
    }
    throw error
  }
  return {
    child,
    rpc,
    wait,
    url: ready.url as string,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exit = once(child, 'exit')
      await rpc('stop')
      await exit
    },
  }
}

test(
  'A survives a Host crash and B receives its merged code and Wiki in a real child Session',
  () => runLoop(false),
  90000,
)
test(
  'progressive Wiki retains overview and recalls a merged change outside the manifest after restart',
  () => runLoop(true),
  90000,
)

test(
  'signed webhook mode restores a merged requirement across Host restart without GitHub scans',
  () => runLoop(true, true),
  150000,
)
async function runLoop(progressive: boolean, events = false) {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-loop-'))
  const repo = join(root, 'repo'),
    remote = join(root, 'remote.git')
  await mkdir(repo)
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  }
  git('init', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  await writeFile(
    join(repo, 'README.md'),
    '# Fixture project\n\nFollow the existing module structure.\n',
  )
  if (progressive) {
    await writeFile(
      join(repo, 'manifest.json'),
      JSON.stringify({
        version: 1,
        repoId: '44',
        overviewPage: 'concepts/project-overview',
        modules: [
          { id: 'guide', title: 'Guide', sources: ['README.md'], tests: [] },
        ],
        exclude: [],
      }),
    )
    git('add', 'manifest.json')
  }
  git('add', 'README.md')
  git('commit', '-m', 'Initial documentation')
  git('clone', '--bare', repo, remote)
  const baseline = git('rev-parse', 'main')
  const otherRepo = join(root, 'other-repo'),
    otherRemote = join(root, 'other-remote.git')
  git('clone', repo, otherRepo)
  git('clone', '--bare', otherRepo, otherRemote)
  const configPath = join(root, 'config.json')
  const route = {
    ...example.repositories[0]!,
    repoId: '44',
    projectId: '44',
    repository: 'o/r',
    localPath: repo,
    gitRemote: remote,
    checks: {
      ...example.repositories[0]!.checks,
      compile: [process.execPath, '--check', 'feature.mjs'],
      unit: [
        process.execPath,
        '-e',
        'import("./feature.mjs").then(m=>{if(m.value!=="A")process.exit(1)})',
      ],
    },
  }
  await mkdir(join(root, 'state'))
  await writeFile(
    configPath,
    JSON.stringify({
      ...example,
      github: {
        ...example.github,
        triggerMode: events ? 'webhook' : 'legacy',
        issueWatch: {
          ...example.github.issueWatch,
          intervalMs: 100,
          rescanIntervalMs: 150,
        },
      },
      wikiDisclosure: {
        ...example.wikiDisclosure,
        ...(events ? { snapshotPollMs: 100 } : {}),
      },
      dataRoot: join(root, 'state'),
      wikiRoot: join(root, 'knowledge'),
      exclusiveWiki: true,
      agentPreset: 'fixture',
      implementationTools: ['fixture_edit'],
      operatorSessionIds: ['operator'],
      repositories: [
        {
          ...route,
          knowledgeManifest: progressive ? 'manifest.json' : undefined,
        },
        { ...route, sourceId: 'second', projectId: 'second' },
        {
          ...route,
          sourceId: 'second',
          projectId: 'isolated',
          repoId: '45',
          repository: 'o/other',
          localPath: otherRepo,
          gitRemote: otherRemote,
        },
        ...(events
          ? [
              {
                ...route,
                repoId: '45',
                projectId: 'other-github',
                repository: 'o/other',
                localPath: otherRepo,
                gitRemote: otherRemote,
              },
            ]
          : []),
      ],
      embedding: { ...example.embedding, dimensions: 2, model: 'fixture' },
      limits: { ...example.limits, pollMs: 50, maxStages: 1 },
    }),
  )
  let host: Awaited<ReturnType<typeof start>> | undefined
  try {
    host = await start(configPath)
    if (events) {
      const push = JSON.stringify({
        repository: { id: 44, full_name: 'o/r' },
        ref: 'refs/heads/main',
        after: baseline,
        deleted: false,
      })
      const response = await fetch(host.url + example.webhook.path, {
        method: 'POST',
        body: push,
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'push',
          'x-github-delivery': crypto.randomUUID(),
          'x-hub-signature-256':
            'sha256=' +
            createHmac('sha256', 'fixture').update(push).digest('hex'),
        },
      })
      expect(response.status).toBe(202)
    }
    if (progressive) {
      await host.wait(
        (m) =>
          m.type === 'task' &&
          m.task.evidence.wikiRefresh &&
          m.task.state === 'completed',
        true,
      )
    }
    const initialized = await host.rpc('command', { line: '/wiki-init o/r' })
    const initId = initialized.result.text
    await host.wait(
      (message) =>
        message.type === 'task' &&
        message.task.id === initId &&
        message.task.state === 'completed',
      true,
    )
    const otherInit = await host.rpc('command', { line: '/wiki-init o/other' })
    await host.wait(
      (message) =>
        message.type === 'task' &&
        message.task.id === otherInit.result.text &&
        message.task.state === 'completed',
      true,
    )
    const payload = JSON.stringify({
      action: 'labeled',
      repository: { id: 44, full_name: 'o/r' },
      label: { name: 'dsh:implement' },
      issue: {
        number: 1,
        state: 'open',
        title: 'Requirement A',
        body: 'Implement the A feature',
        updated_at: 'v1',
        html_url: 'https://github.com/o/r/issues/1',
      },
    })
    const headers = {
      'content-type': 'application/json',
      'x-github-event': 'issues',
      'x-github-delivery': events ? crypto.randomUUID() : 'delivery-a',
      'x-hub-signature-256':
        'sha256=' +
        createHmac('sha256', 'fixture').update(payload).digest('hex'),
    }
    expect(
      (
        await fetch(host.url + example.webhook.path, {
          method: 'POST',
          headers,
          body: payload,
        })
      ).status,
    ).toBe(202)
    expect(
      (
        await fetch(host.url + example.webhook.path, {
          method: 'POST',
          headers,
          body: payload,
        })
      ).status,
    ).toBe(events ? 200 : 202)
    const awaiting = await host.wait(
      (message) =>
        message.type === 'task' &&
        message.task.input.title === 'Requirement A' &&
        message.task.state === 'awaiting_merge',
      true,
    )
    const taskA = awaiting.task.id
    if (events) {
      const traffic = await host.rpc('idle-traffic')
      expect(traffic.start.api).toBeGreaterThan(0)
      expect(traffic.start.git).toBeGreaterThan(0)
      expect(traffic.api).toBe(0)
      expect(traffic.git).toBe(0)
    }
    const beforeMerge = await host.rpc('inspect', { taskId: taskA })
    expect(beforeMerge.judgedTaskIds).not.toContain(taskA)
    const pr = await host.rpc('merge')
    const mergedEvent = JSON.stringify({
      action: 'closed',
      repository: { id: 44, full_name: 'o/r' },
      pull_request: pr,
    })
    const mergeHeaders = {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': events ? crypto.randomUUID() : 'merge-a',
      'x-hub-signature-256':
        'sha256=' +
        createHmac('sha256', 'fixture').update(mergedEvent).digest('hex'),
    }
    for (let repeat = 0; repeat < 2; repeat++)
      expect(
        (
          await fetch(host.url + example.webhook.path, {
            method: 'POST',
            headers: mergeHeaders,
            body: mergedEvent,
          })
        ).status,
      ).toBe(events && repeat > 0 ? 200 : 202)
    if (progressive) {
      const written = await host.wait(
        (m) =>
          m.type === 'task' &&
          m.task.id === taskA &&
          m.task.state === 'indexing',
        true,
      )
      expect(written.task.evidence.pages).toEqual([
        'projects/repo-44/changes/' + taskA,
      ])
    }
    await host.wait((message) => message.type === 'index-failed')
    const evaluated = await host.rpc('inspect', { taskId: taskA })
    expect(
      evaluated.judgedTaskIds.filter((id: string) => id === taskA),
    ).toHaveLength(1)
    expect(evaluated.evaluationReports).toHaveLength(1)
    const exit = once(host.child, 'exit')
    host.child.kill('SIGKILL')
    await exit
    host = await start(configPath)
    await host.wait(
      (message) =>
        message.type === 'task' &&
        message.task.id === taskA &&
        message.task.state === 'completed',
    )
    const a = await host.rpc('inspect', { taskId: taskA })
    expect(a.judgedTaskIds.filter((id: string) => id === taskA)).toHaveLength(0)
    expect(
      a.evaluationReports.map(
        (report: { reportId: string }) => report.reportId,
      ),
    ).toEqual(
      evaluated.evaluationReports.map(
        (report: { reportId: string }) => report.reportId,
      ),
    )
    const changes = a.pages.filter((row: any) => row.id.includes('/changes/'))
    expect(changes).toHaveLength(1)
    expect(
      a.vectors.filter((row: any) => row.id === changes[0].id),
    ).toHaveLength(1)
    expect(git('rev-parse', 'main')).toBe(baseline)
    const submitted = await host.rpc('submit', {
      input: {
        sourceProjectId: 'second',
        externalRequirementId: '2',
        revision: 'v1',
        deliveryKey: 'delivery-b',
        title: 'Requirement B',
        body: 'Extend the A feature',
        sourceUrl: 'https://example.invalid/requirements/2',
      },
    })
    await host.wait(
      (message) =>
        message.type === 'task' &&
        message.task.id === submitted.taskId &&
        message.task.state === 'blocked',
    )
    const b = await host.rpc('inspect', { taskId: submitted.taskId })
    git(
      'merge-base',
      '--is-ancestor',
      pr.merge_commit_sha,
      b.task.evidence.baseSha,
    )
    expect(
      await readFile(
        join(b.task.evidence.worktree.path, 'feature.mjs'),
        'utf8',
      ),
    ).toContain('"A"')
    if (progressive) {
      expect(b.sessions.join('\n')).toContain(
        'projects/repo-44/concepts/project-overview',
      )
      expect(b.sessions.join('\n')).toContain('Published A')
    }
    expect(b.sessions.join('\n')).toContain(changes[0].id)
    expect(b.sessions.join('\n')).toContain(changes[0].value.digest)
    expect(b.sessions.join('\n')).toContain(pr.merge_commit_sha)
    expect(b.requests).toContain('Published A')
    const isolated = await host.rpc('submit', {
      input: {
        sourceProjectId: 'isolated',
        externalRequirementId: '3',
        revision: 'v1',
        deliveryKey: 'delivery-c',
        title: 'Requirement C',
        body: 'Inspect this separate project',
        sourceUrl: 'https://example.invalid/requirements/3',
      },
    })
    await host.wait(
      (message) =>
        message.type === 'task' &&
        message.task.id === isolated.taskId &&
        message.task.state === 'blocked',
    )
    const c = await host.rpc('inspect', { taskId: isolated.taskId })
    expect(c.sessions.join('\n')).toContain('projects/repo-45/sources/')
    expect(c.sessions.join('\n')).not.toContain('projects/repo-44/')
    expect(c.sessions.join('\n')).not.toContain('Published A')
  } finally {
    await host?.stop()
    await rm(root, { recursive: true, force: true })
  }
}
