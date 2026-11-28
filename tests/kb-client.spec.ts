// @vitest-environment jsdom
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { join, dirname } from 'node:path'
import { webcrypto } from 'node:crypto'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { expect, test } from 'vitest'

test.each(['DocEditor', 'SchemaEditor'])(
  '%s locks the submitted draft until its save completes',
  async (name) => {
    const require = createRequire(import.meta.url)
    const source = await readFile(
      join(
        dirname(require.resolve('@weibaohui/dsh-kb/package.json')),
        'client/index.js',
      ),
      'utf8',
    )
    const module = { exports: {} as Record<string, unknown> }
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const globals = globalThis as typeof globalThis & {
      IS_REACT_ACT_ENVIRONMENT?: boolean
    }
    const previous = globals.IS_REACT_ACT_ENVIRONMENT
    globals.IS_REACT_ACT_ENVIRONMENT = true
    let finish: ((response: Response) => void) | undefined
    try {
      runInNewContext(source + '\nmodule.exports.TestEditor = ' + name, {
        React,
        module,
        require,
        document,
        window,
        URL,
        console,
        setTimeout,
        clearTimeout,
        AbortController,
        crypto: webcrypto,
        async fetch(_url: string, init?: RequestInit) {
          if (init?.method === 'PUT')
            return new Promise<Response>((resolve) => {
              finish = resolve
            })
          return name === 'SchemaEditor'
            ? new Response(
                JSON.stringify({
                  ok: true,
                  text: '# Rules\n\noriginal',
                  digest: 'old',
                }),
              )
            : new Response('# Page\n\noriginal', { headers: { ETag: '"old"' } })
        },
      })
      const Editor = module.exports.TestEditor as React.ComponentType<
        Record<string, unknown>
      >
      await act(async () => {
        root.render(
          React.createElement(Editor, {
            rel: 'wiki/sources/a.md',
            kb: 'repo-44',
            onHint() {},
            onDone() {},
          }),
        )
      })
      const textarea = container.querySelector('textarea')!
      await act(async () => {
        Simulate.change(textarea, {
          target: { value: '# A\n\ndraft A' },
        } as never)
      })
      const save = [...container.querySelectorAll('button')].find((button) =>
        /^(保存|Save)$/.test(button.textContent ?? ''),
      )!
      await act(async () => {
        save.click()
      })
      expect(textarea.disabled).toBe(true)
      expect(save.disabled).toBe(true)
    } finally {
      await act(async () => {
        finish?.(new Response(JSON.stringify({ ok: true, digest: 'new' })))
        await Promise.resolve()
      })
      await act(async () => root.unmount())
      container.remove()
      if (previous === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT
      else globals.IS_REACT_ACT_ENVIRONMENT = previous
    }
  },
)

test('each editor saves its own read revision and preserves text after conflict', async () => {
  const require = createRequire(import.meta.url)
  const source = await readFile(
    join(
      dirname(require.resolve('@weibaohui/dsh-kb/package.json')),
      'client/index.js',
    ),
    'utf8',
  )
  let reads = 0
  const saved: Record<string, unknown>[] = []
  const module = { exports: {} as Record<string, unknown> }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const globals = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previous = globals.IS_REACT_ACT_ENVIRONMENT
  globals.IS_REACT_ACT_ENVIRONMENT = true
  try {
    runInNewContext(source + '\nmodule.exports.DocEditor = DocEditor', {
      React,
      module,
      require,
      document,
      window,
      URL,
      console,
      setTimeout,
      clearTimeout,
      AbortController,
      crypto: webcrypto,
      async fetch(_url: string, init?: RequestInit) {
        if (init?.method === 'PUT') {
          saved.push(JSON.parse(String(init.body)))
          return new Response(JSON.stringify({ ok: false, error: 'Changed' }), {
            status: 409,
          })
        }
        reads++
        return new Response('# Title\n\noriginal', {
          headers: { ETag: '"revision-' + reads + '"' },
        })
      },
    })
    const Editor = module.exports.DocEditor as React.ComponentType<
      Record<string, unknown>
    >
    let done = 0
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          ...['a', 'b'].map((key) =>
            React.createElement(Editor, {
              key,
              rel: 'wiki/sources/a.md',
              kb: 'repo-44',
              onDone() {
                done++
              },
              onHint() {},
            }),
          ),
        ),
      )
    })
    const textarea = container.querySelector('textarea')!
    await act(async () => {
      Simulate.change(textarea, {
        target: { value: '# Title\n\nmy edit' },
      } as never)
    })
    const save = [...container.querySelectorAll('button')].find((button) =>
      /^(保存|Save)$/.test(button.textContent ?? ''),
    )!
    await act(async () => {
      save.click()
    })
    expect(saved[0]?.expectedDigest).toBe('revision-1')
    expect(saved[0]?.operationId).toBeTypeOf('string')
    expect(textarea.value).toContain('my edit')
    expect(done).toBe(0)
    await act(async () => {
      save.click()
    })
    expect(saved[1]?.operationId).toBe(saved[0]?.operationId)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    if (previous === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT
    else globals.IS_REACT_ACT_ENVIRONMENT = previous
  }
})
