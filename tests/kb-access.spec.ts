import { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage } from 'node:http'
import { expect, test } from 'vitest'
import example from '../config.example.json'
import { ConfigSchema } from '../src/config.ts'
import { createWikiAccess } from '../src/wiki/kb-access.ts'

test('rc.5 admission uses its public connection fence and requires a loopback bind', async () => {
  const config = ConfigSchema.parse(example)
  const ctx = new Context()
  let rejection: number | undefined = 401
  ctx.provide('webServer', { host: '127.0.0.1' } as never)
  ctx.provide('connection', {
    requestRejection() {
      return rejection
    },
  } as never)
  const req = {
    headers: { host: '127.0.0.1:1234', origin: 'http://127.0.0.1:1234' },
    socket: { remoteAddress: '127.0.0.1' },
  } as IncomingMessage
  try {
    const authorize = createWikiAccess(ctx, config)
    expect(() => authorize(req, false)).toThrow('Sign in')
    rejection = undefined
    expect(() => authorize(req, false)).not.toThrow()
    req.headers.forwarded = 'for=127.0.0.1'
    expect(() => authorize(req, false)).toThrow()
  } finally {
    await ctx.fiber.dispose()
  }
  const remote = new Context()
  remote.provide('webServer', { host: '0.0.0.0' } as never)
  try {
    expect(() => createWikiAccess(remote, config)).toThrow()
  } finally {
    await remote.fiber.dispose()
  }
})
