import { expect, test } from 'vitest'
import { createHmac } from 'node:crypto'
import { verifyEvent } from '../src/github/webhook.ts'
test('accepts signed bytes and rejects forged or oversized delivery', () => {
  const body = Buffer.from('{"action":"labeled"}')
  const signature =
    'sha256=' + createHmac('sha256', 'secret').update(body).digest('hex')
  expect(verifyEvent(body, signature, 'secret', 1024)).toEqual({
    action: 'labeled',
  })
  expect(() => verifyEvent(body, signature, 'other', 1024)).toThrow()
  expect(() => verifyEvent(body, signature, 'secret', 1)).toThrow()
})
