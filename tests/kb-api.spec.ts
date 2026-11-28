import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import { SqliteStore } from '../src/sqlite-store.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { ProjectCatalog } from '../src/wiki/layout.ts'
import { createKbApi } from '../src/wiki/kb-api.ts'

test('management requires owner admission and scopes reads and revisioned writes to a configured project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-api-'))
  const store = new SqliteStore(':memory:')
  const config = ConfigSchema.parse({
    ...example,
    dataRoot: join(root, 'data'),
    wikiRoot: join(root, 'wiki'),
    exclusiveWiki: true,
    wikiWeb: { access: 'local-owner', singleOwner: true },
  })
  const catalog = new ProjectCatalog(config.dataRoot, config.wikiRoot, store)
  const wiki = new Wiki(
    config.wikiRoot,
    store,
    { maxBytes: 4096, pageSize: 4, exclusive: true },
    catalog,
  )
  const api = createKbApi({
    config,
    store,
    wiki,
    catalog,
    initialize: async () => 'task-1',
    wake() {},
  })
  const server = createServer((req, res) => {
    void api.route.handler(
      req,
      res,
      req.headers.authorization === 'fixture-owner' ? ({} as never) : undefined,
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('missing address')
  const base = 'http://127.0.0.1:' + address.port + '/dsh-kb/api'
  const headers = {
    authorization: 'fixture-owner',
    'content-type': 'application/json',
  }
  try {
    expect((await fetch(base + '/kbs')).status).toBe(401)
    expect((await fetch(base + '/kbs', { headers })).status).toBe(200)
    expect((await fetch(base + '/tree', { headers })).status).toBe(400)
    expect((await fetch(base + '/tree?kb=repo-999', { headers })).status).toBe(
      403,
    )
    const kb = 'repo-' + config.repositories[0]!.repoId
    const path = 'wiki/sources/readme.md'
    const write = (
      text: string,
      expectedDigest: string | null,
      operationId: string,
    ) =>
      fetch(base + '/doc?kb=' + kb, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ path, text, expectedDigest, operationId }),
      })
    expect((await write('# Readme\n\noriginal\n', null, 'one')).status).toBe(
      200,
    )
    const doc = await (
      await fetch(base + '/doc?kb=' + kb + '&path=' + path, { headers })
    ).json()
    expect(
      (await write('# Readme\n\nchanged\n', doc.doc.digest, 'two')).status,
    ).toBe(200)
    expect(
      (await write('# Readme\n\nstale\n', doc.doc.digest, 'three')).status,
    ).toBe(409)
    expect(
      (
        await fetch(base + '/doc?kb=' + kb, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ path, text: 'missing revision' }),
        })
      ).status,
    ).toBe(428)
    expect(
      (await fetch(base + '/file?kb=' + kb + '&path=../secret', { headers }))
        .status,
    ).toBe(400)
    const latest = await (
      await fetch(base + '/doc?kb=' + kb + '&path=' + path, { headers })
    ).json()
    expect(
      (
        await fetch(base + '/doc?kb=' + kb + '&path=' + path, {
          method: 'DELETE',
          headers,
          body: JSON.stringify({
            expectedDigest: latest.doc.digest,
            operationId: 'delete',
          }),
        })
      ).status,
    ).toBe(200)
    const trash = await (
      await fetch(base + '/trash?kb=' + kb, { headers })
    ).json()
    expect(trash.items[0].text).toBeUndefined()
    const restored = {
      entry: trash.items[0].entry,
      expectedDigest: null,
      operationId: 'restore-trash',
    }
    for (let n = 0; n < 2; n++)
      expect(
        (
          await fetch(base + '/trash/restore?kb=' + kb, {
            method: 'POST',
            headers,
            body: JSON.stringify(restored),
          })
        ).status,
      ).toBe(200)
  } finally {
    await api.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await wiki.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
