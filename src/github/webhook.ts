/** Signed webhook decoding and body admission. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { LylflowError } from '../error.ts'
/** @returns A decoded signed event, after limiting the original bytes. */
export function verifyEvent(
  body: Buffer,
  signature: string,
  secret: string,
  maxBytes: number,
): unknown {
  if (body.length > maxBytes)
    throw new LylflowError('LIMIT', 'Webhook body exceeds configured limit')
  const expected = createHmac('sha256', secret).update(body).digest()
  if (!/^sha256=[a-f0-9]{64}$/.test(signature))
    throw new LylflowError('SIGNATURE', 'Invalid webhook signature')
  const actual = Buffer.from(signature.slice(7), 'hex')
  if (!timingSafeEqual(expected, actual))
    throw new LylflowError('SIGNATURE', 'Invalid webhook signature')
  return JSON.parse(body.toString('utf8'))
}
/** Reservations last through persistence, including a disconnected request. */
export class WebhookAdmission {
  private count = 0
  private bytes = 0
  constructor(
    readonly maxRequests: number,
    readonly maxBytes: number,
    readonly maxBody: number,
  ) {}
  reserve(): () => void {
    if (
      this.count >= this.maxRequests ||
      this.bytes + this.maxBody > this.maxBytes
    )
      throw new LylflowError('OVERLOAD', 'Webhook capacity exhausted')
    this.count++
    this.bytes += this.maxBody
    let released = false
    return () => {
      if (!released) {
        released = true
        this.count--
        this.bytes -= this.maxBody
      }
    }
  }
  async read(req: IncomingMessage, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted()
    const abort = () =>
      req.destroy(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error('Webhook read aborted'),
      )
    signal?.addEventListener('abort', abort, { once: true })
    const chunks: Buffer[] = []
    let size = 0
    try {
      for await (const chunk of req) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += bytes.length
        if (size > this.maxBody)
          throw new LylflowError(
            'LIMIT',
            'Webhook body exceeds configured limit',
          )
        chunks.push(bytes)
      }
      signal?.throwIfAborted()
      return Buffer.concat(chunks, size)
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }
}
