/** Management admission relies on the Host's authenticated connection. */
import type { IncomingMessage } from 'node:http'
import type { Config } from '../config.ts'
import { LylflowError } from '../error.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'

/** Resolve the released connection fence or the current WebServer identity handoff. */
export function createWikiAccess(ctx: Context, config: Config) {
  const server = ctx.get('webServer')
  if (
    config.wikiWeb.access === 'local-owner' &&
    (!server || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(server.host))
  )
    throw new LylflowError(
      'CONFIG',
      'Local-owner Wiki management requires the Host to bind a loopback address',
    )
  const connection = ctx.get('connection')
  return (req: IncomingMessage, authenticated: boolean): void => {
    if (
      connection &&
      'requestRejection' in connection &&
      typeof connection.requestRejection === 'function'
    ) {
      const rejection: unknown = connection.requestRejection(req)
      if (rejection !== undefined) {
        if (rejection === 401)
          throw new LylflowError(
            'UNAUTHENTICATED',
            'Sign in to the Host before opening the Wiki',
          )
        throw new LylflowError(
          'FORBIDDEN',
          'The Host rejected this Wiki request',
        )
      }
      authorizeWiki(config, req, true)
      return
    }
    authorizeWiki(config, req, authenticated)
  }
}

export function authorizeWiki(
  config: Config,
  req: IncomingMessage,
  authenticated: boolean,
): void {
  if (!authenticated)
    throw new LylflowError(
      'UNAUTHENTICATED',
      'Sign in to the Host before opening the Wiki',
    )
  if (config.wikiWeb.access === 'disabled')
    throw new LylflowError(
      'FORBIDDEN',
      'Wiki management is disabled. Configure wikiWeb.access and the local single-owner deployment.',
    )
  if (config.wikiWeb.access !== 'local-owner' || !config.wikiWeb.singleOwner)
    throw new LylflowError(
      'FORBIDDEN',
      'This Host has no Wiki owner identity provider',
    )
  const remote = req.socket.remoteAddress
  if (
    req.headers.forwarded ||
    Object.keys(req.headers).some((name) => name.startsWith('x-forwarded-'))
  )
    throw new LylflowError(
      'FORBIDDEN',
      'Local-owner Wiki management does not accept proxy requests',
    )
  if (!remote || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote))
    throw new LylflowError(
      'FORBIDDEN',
      'Wiki management requires a local single-owner Host',
    )
  const host = req.headers.host
  if (!host) throw new LylflowError('FORBIDDEN', 'Missing Host header')
  const target = new URL('http://' + host)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname))
    throw new LylflowError(
      'FORBIDDEN',
      'Wiki management requires a loopback Host name',
    )
  if (req.headers.origin) {
    const origin = new URL(req.headers.origin)
    if (
      origin.host !== target.host ||
      !['http:', 'https:'].includes(origin.protocol)
    )
      throw new LylflowError(
        'FORBIDDEN',
        'Wiki request origin does not match the Host',
      )
  }
}
