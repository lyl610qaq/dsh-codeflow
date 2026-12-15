// @vitest-environment jsdom
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { webcrypto } from 'node:crypto'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'

async function client(fetcher: typeof fetch) {
  const require = createRequire(import.meta.url)
  const source = await readFile(
    join(
      dirname(require.resolve('@weibaohui/dsh-kb/package.json')),
      'client/index.js',
    ),
    'utf8',
  )
  const module = {
    exports: {} as Record<string, React.ComponentType<Record<string, unknown>>>,
  }
  runInNewContext(
    source +
      '\nt = makeT(key => ZH[key]); module.exports.Summary = EvaluationSummaryView; module.exports.Report = EvaluationReportView; module.exports.Conflicts = ProjectConflicts; module.exports.Investigation = typeof EvaluationInvestigationView === "function" ? EvaluationInvestigationView : () => null; module.exports.InvestigationSummary = typeof EvaluationInvestigationSummary === "function" ? EvaluationInvestigationSummary : () => null;',
    {
      React,
      require,
      module,
      document,
      window,
      URL,
      console,
      AbortController,
      setTimeout,
      clearTimeout,
      crypto: webcrypto,
      fetch: fetcher,
    },
  )
  return module.exports
}
const dimensions = {
  toolAccuracy: {
    status: 'scored',
    score: 20,
    reason: '<script>attack</script>',
    evidenceIds: [],
  },
  resultQuality: {
    status: 'scored',
    score: 95,
    reason: 'Good',
    evidenceIds: [],
  },
  contentDifference: {
    status: 'scored',
    score: 0,
    reason: 'Equivalent',
    evidenceIds: [],
  },
  sourceCredibility: {
    status: 'scored',
    score: 95,
    reason: 'Good',
    evidenceIds: [],
  },
  completeness: {
    status: 'scored',
    score: 90,
    reason: 'Good',
    evidenceIds: [],
  },
  consistency: {
    status: 'not_applicable',
    score: null,
    reason: 'No comparison',
    evidenceIds: [],
  },
  retrievalQuality: {
    status: 'unavailable',
    score: null,
    reason: 'No retrieval',
    evidenceIds: [],
  },
}
async function mounted(
  run: (
    container: HTMLDivElement,
    root: ReturnType<typeof createRoot>,
  ) => Promise<void>,
) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  try {
    await run(container, root)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    if (previous === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT
    else globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
}
test('seven dimension summaries distinguish annotations, rejection and unavailable evidence', async () => {
  const { Summary } = await client(fetch)
  const summary = {
    reportId: 'report-1',
    pageId: 'projects/repo-44/concepts/a',
    taskId: 'task-1',
    decision: 'accepted_with_annotations',
    dimensions,
    annotations: ['Tool use below threshold'],
    reasons: [],
    createdAt: '2026-12-07T00:00:00Z',
  }
  await mounted(async (container, root) => {
    const render = async (evaluation: unknown) =>
      act(async () =>
        root.render(
          React.createElement(Summary!, { kb: 'repo-44', evaluation }),
        ),
      )
    await render({ status: 'assessed', summary })
    expect(container.textContent).toContain('已收录，过程有低分项')
    expect(container.textContent).toContain('数据不足')
    expect(container.textContent).toContain('不适用')
    expect(container.textContent).toContain('<script>attack</script>')
    expect(container.querySelector('script')).toBeNull()
    expect(
      container.querySelectorAll('[data-evaluation-dimension]'),
    ).toHaveLength(7)
    await render({
      status: 'rejected',
      summary: { ...summary, decision: 'rejected' },
    })
    expect(container.textContent).toContain('知识未收录')
    await render({ status: 'unassessed' })
    expect(container.textContent).toContain('未评测')
    expect(
      container.querySelectorAll('[data-evaluation-dimension]'),
    ).toHaveLength(0)
  })
})
test('candidate evidence shortages and infrastructure failures are separate from quality rejection', async () => {
  const { InvestigationSummary } = await client(fetch)
  await mounted(async (container, root) => {
    const render = async (status: string) =>
      act(async () =>
        root.render(
          React.createElement(InvestigationSummary!, {
            kb: 'repo-44',
            investigation: {
              runId: 'run',
              status,
              stopReason:
                status === 'failed' ? 'infra_error' : 'budget_exhausted',
            },
          }),
        ),
      )
    await render('inconclusive')
    expect(container.textContent).toContain('证据不足，待补充')
    expect(container.textContent).not.toContain('知识未收录')
    await render('failed')
    expect(container.textContent).toContain('评测服务失败')
    expect(container.textContent).not.toContain('知识未收录')
  })
})
test('investigation details show claims, checks, paged evidence and unknown tokens as text', async () => {
  const requests: string[] = []
  const fetcher: typeof fetch = async (url) => {
    const request = new URL(String(url), 'http://fixture/')
    requests.push(request.pathname + request.search)
    const check = {
      runId: 'run',
      request: {
        checkId: 'check',
        claimId: 'claim',
        kind: 'read_repository',
        reason: 'Inspect implementation',
      },
      state: 'finished',
      evidenceId: 'evidence-a',
    }
    if (request.pathname.endsWith('/checks'))
      return new Response(
        JSON.stringify({
          ok: true,
          kbId: 'repo-44',
          runId: 'run',
          items: [check],
        }),
      )
    return new Response(
      JSON.stringify({
        ok: true,
        kbId: 'repo-44',
        runId: 'run',
        state: {
          runId: 'run',
          status: 'inconclusive',
          stopReason: 'budget_exhausted',
          usage: {
            calls: 2,
            rounds: 1,
            elapsedMs: 50,
            inputTokens: null,
            outputTokens: null,
          },
          checks: [
            {
              claimId: 'claim',
              text: 'Durability claim',
              status: 'refuted',
              reason: 'Counterexample',
              supportingIds: [],
              refutingIds: ['evidence-a'],
            },
          ],
        },
        items: [
          {
            evidenceId: request.searchParams.has('cursor')
              ? 'evidence-b'
              : 'evidence-a',
            checkId: 'check',
            repoId: '44',
            kind: 'read_repository',
            locator: 'src/storage.ts',
            version: 'commit',
            digest: 'hash',
            status: 'available',
            complete: true,
            excerpt: '<script>untrusted</script> [bad](javascript:attack)',
          },
        ],
        nextCursor: request.searchParams.has('cursor')
          ? undefined
          : 'next-page',
      }),
    )
  }
  const { Investigation } = await client(fetcher)
  await mounted(async (container, root) => {
    await act(async () =>
      root.render(
        React.createElement(Investigation!, { kb: 'repo-44', runId: 'run' }),
      ),
    )
    expect(container.textContent).toContain('证据不足，待补充')
    expect(container.textContent).toContain('Durability claim')
    expect(container.textContent).toContain('反证')
    expect(container.textContent).toContain('Inspect implementation')
    expect(container.textContent).toContain('未知')
    expect(container.textContent).toContain('预算已耗尽')
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
    const more = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('继续加载证据'),
    )
    expect(more).toBeTruthy()
    await act(async () =>
      more!.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    )
    expect(requests.some((url) => url.includes('cursor=next-page'))).toBe(true)
    expect(container.textContent).toContain('evidence-b')
  })
})
test('a late investigation page failure cannot replace a newly selected project', async () => {
  let rejectOld!: (reason: Error) => void
  let oldSignal: AbortSignal | undefined
  const fetcher: typeof fetch = async (url, init) => {
    const request = new URL(String(url), 'http://fixture/')
    if (request.searchParams.has('cursor')) {
      oldSignal = init!.signal!
      return new Promise<Response>((_resolve, reject) => {
        rejectOld = reject
      })
    }
    const kbId = request.searchParams.get('kb')!
    const runId = request.searchParams.get('runId')!
    return new Response(
      JSON.stringify({
        ok: true,
        kbId,
        runId,
        state: { runId, status: 'checking', checks: [] },
        items: [],
        nextCursor: request.pathname.endsWith('/investigation')
          ? 'next'
          : undefined,
      }),
    )
  }
  const { Investigation } = await client(fetcher)
  await mounted(async (container, root) => {
    await act(async () =>
      root.render(
        React.createElement(Investigation!, { kb: 'repo-44', runId: 'old' }),
      ),
    )
    const more = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('继续加载证据'),
    )!
    await act(async () =>
      more.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    )
    await act(async () =>
      root.render(
        React.createElement(Investigation!, { kb: 'repo-45', runId: 'new' }),
      ),
    )
    expect(oldSignal?.aborted).toBe(true)
    await act(async () => rejectOld(Error('OLD PROJECT ERROR')))
    expect(container.textContent).not.toContain('OLD PROJECT ERROR')
    expect(
      container.querySelector('[data-evaluation-investigation="new"]'),
    ).toBeTruthy()
  })
})
test('an expanded investigation refreshes when its queue checkpoint advances', async () => {
  let status = 'checking'
  const fetcher: typeof fetch = async (url) => {
    const request = new URL(String(url), 'http://fixture/')
    return new Response(
      JSON.stringify({
        ok: true,
        kbId: 'repo-44',
        runId: 'run',
        state: { runId: 'run', status, checks: [] },
        items: [],
      }),
    )
  }
  const { InvestigationSummary } = await client(fetcher)
  await mounted(async (container, root) => {
    const render = () =>
      act(async () =>
        root.render(
          React.createElement(InvestigationSummary!, {
            kb: 'repo-44',
            investigation: { runId: 'run', status },
          }),
        ),
      )
    await render()
    await act(async () =>
      container
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true })),
    )
    expect(
      container.querySelector('[data-evaluation-investigation]')?.textContent,
    ).toContain('正在核验证据')
    status = 'inconclusive'
    await render()
    expect(
      container.querySelector('[data-evaluation-investigation]')?.textContent,
    ).toContain('证据不足，待补充')
  })
})
test('queued conflict decisions show pending state and refresh after the configured polling interval', async () => {
  vi.useFakeTimers()
  let submitted = false
  let changed = 0
  const fetcher: typeof fetch = async (url) => {
    const path = new URL(String(url), 'http://fixture/').pathname
    if (path.endsWith('/status'))
      return new Response(JSON.stringify({ ok: true, pollMs: 1000 }))
    if (path.endsWith('/conflicts/resolve')) {
      submitted = true
      return new Response(
        JSON.stringify({
          ok: true,
          result: { taskId: 'task', state: 'queued' },
        }),
        { status: 202 },
      )
    }
    if (path.endsWith('/conflicts/file'))
      return new Response(
        JSON.stringify({
          ok: true,
          candidateId: 'candidate',
          id: 'projects/repo-44/concepts/a',
          text: 'Candidate body',
          currentDigest: 'current',
          state: submitted ? 'accepted' : 'pending',
        }),
      )
    return new Response(
      JSON.stringify({
        ok: true,
        items: submitted
          ? []
          : [
              {
                candidateId: 'candidate',
                id: 'projects/repo-44/concepts/a',
                state: 'pending',
              },
            ],
      }),
    )
  }
  try {
    const { Conflicts } = await client(fetcher)
    await mounted(async (container, root) => {
      const click = async (label: string) =>
        act(async () => {
          const button = [...container.querySelectorAll('button')].find(
            (item) => item.textContent?.includes(label),
          )
          expect(button).toBeTruthy()
          button!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        })
      await act(async () =>
        root.render(
          React.createElement(Conflicts!, {
            kb: 'repo-44',
            exclusive: true,
            onHint() {},
            onChanged() {
              changed++
            },
          }),
        ),
      )
      await click('projects/repo-44')
      await click('采纳候选')
      expect(container.textContent).toContain('等待知识评测')
      await act(async () => vi.advanceTimersByTimeAsync(1000))
      expect(container.textContent).not.toContain('等待知识评测')
      expect(changed).toBe(2)
    })
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
test('report responses are escaped and cannot replace a different project after switching', async () => {
  const pending: {
    resolve: (response: Response) => void
    signal: AbortSignal
  }[] = []
  const fetcher: typeof fetch = async (_url, init) =>
    new Promise<Response>((resolve) => {
      pending.push({ resolve, signal: init!.signal! })
    })
  const { Report } = await client(fetcher)
  const report = (repoId: string, reportId: string, label: string) => ({
    ok: true,
    report: {
      repoId,
      reportId,
      taskId: 'task',
      pageId: 'projects/repo-' + repoId + '/concepts/a',
      assessment: {
        dimensions,
        findings: [{ message: label }],
        change: {
          kind: 'addition',
          effectiveIncrement: '[unsafe](javascript:attack)',
        },
      },
      ruleFacts: {
        retrieval: { precision: null, recall: null },
        toolAccuracy: {
          correct: 0,
          incorrect: 0,
          unassessable: 1,
          total: 1,
          coverage: 0,
        },
      },
      decision: {
        kind: 'accepted_with_annotations',
        annotations: [],
        reasons: [],
      },
      judge: { provider: 'fixture', model: 'judge' },
    },
  })
  await mounted(async (container, root) => {
    await act(async () =>
      root.render(
        React.createElement(Report!, { kb: 'repo-44', reportId: 'old' }),
      ),
    )
    await act(async () =>
      root.render(
        React.createElement(Report!, { kb: 'repo-45', reportId: 'new' }),
      ),
    )
    expect(pending[0]?.signal.aborted).toBe(true)
    await act(async () =>
      pending[1]!.resolve(
        new Response(
          JSON.stringify(report('45', 'new', '<script>new evidence</script>')),
        ),
      ),
    )
    expect(container.textContent).toContain('new evidence')
    expect(container.textContent).toContain('实测召回率：—')
    expect(container.textContent).not.toMatch(/实测召回率：(?:0|100)%/)
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
    await act(async () =>
      pending[0]!.resolve(
        new Response(JSON.stringify(report('44', 'old', 'OLD PROJECT'))),
      ),
    )
    expect(container.textContent).not.toContain('OLD PROJECT')
    expect(container.textContent).toContain('new evidence')
  })
})
