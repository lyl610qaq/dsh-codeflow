// Run under the desktop Electron binary with ELECTRON_RUN_AS_NODE=1.
import { createRequire, registerHooks } from 'node:module'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const runtime = resolve(process.argv[2])
const runtimeRequire = createRequire(join(runtime, 'package.json'))
let resolvingRuntime = false
const pluginRoot = new URL('../../', import.meta.url).href
registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.startsWith('@deepseek-ai/') &&
      context.parentURL?.startsWith(pluginRoot) &&
      !resolvingRuntime
    ) {
      resolvingRuntime = true
      try {
        return next(
          pathToFileURL(runtimeRequire.resolve(specifier)).href,
          context,
        )
      } finally {
        resolvingRuntime = false
      }
    }
    return next(specifier, context)
  },
})
const { Context } = await import('@deepseek-ai/cordis')
const { default: Storage } = await import('@deepseek-ai/dsh-storage')
const { default: DefaultModel } = await import(
  '@deepseek-ai/dsh-agent-default-model'
)
assert.equal(typeof DefaultModel.prototype.currentSelection, 'function')
const { apply } = await import('../../lib/index.js')
const { default: Worktree } = await import('../../lib/worktree-provider.js')
assert.equal(typeof Worktree.prototype.create, 'function')
assert.equal(typeof Worktree.prototype.restore, 'function')
const ctx = new Context()
let registeredRoute
ctx.provide('webServer', {
  host: '127.0.0.1',
  register(route) {
    registeredRoute = route
    return () => {
      registeredRoute = undefined
    }
  },
})
ctx.provide('credentials', {
  async resolve() {
    return { value: 'fixture-credential' }
  },
})
ctx.provide('agents', {
  get() {
    return undefined
  },
})
ctx.provide('commands', {})
ctx.provide('agentPresets', {
  async resolve() {
    return { id: 'standard' }
  },
})
ctx.provide('agentDefaultModel', {
  currentSelection() {
    return { provider: 'fixture', model: 'fixture' }
  },
})
ctx.provide('subagents', {})
ctx.provide('subprocess', {})
ctx.provide('worktrees', {})
await ctx.plugin(Storage)
const directory = await mkdtemp(join(tmpdir(), 'lylflow-desktop-'))
try {
  const config = JSON.parse(
    await readFile(
      new URL('../../config.example.json', import.meta.url),
      'utf8',
    ),
  )
  config.dataRoot = directory
  config.wikiRoot = join(directory, 'wiki')
  await apply(ctx, config)
  assert.equal(registeredRoute.path, config.webhook.path)
  assert.equal(ctx.get('eliKb'), undefined)
  assert.equal(typeof ctx.get('lylflow').registerSource, 'function')
  await ctx.fiber.dispose()
  assert.equal(registeredRoute, undefined)
  console.log(
    JSON.stringify({
      node: process.versions.node,
      runtime: JSON.parse(
        await readFile(
          join(runtime, 'node_modules/@deepseek-ai/dsh-storage/package.json'),
          'utf8',
        ),
      ).version,
      mounted: true,
      disposed: true,
    }),
  )
} finally {
  await ctx.fiber.dispose()
  await rm(directory, { recursive: true, force: true })
}
