import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { createLoopHost } from './fixtures/requirement-loop-host.mjs'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'
import { SqliteStore } from '../src/sqlite-store.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { ProjectCatalog } from '../src/wiki/layout.ts'
import { archive } from '../src/wiki/project.ts'
import { WikiTasks } from '../src/wiki/kb-tasks.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'
import { GitHubApi } from '../src/github/api.ts'
import { createStages } from '../src/stages.ts'
import { digest } from '../src/ids.ts'
import { judgeResponse } from './fixtures/evaluation-response.mjs'

test('background Wiki compilation inherits the deployment model without an agent-created override', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lylflow-default-model-'))
  await writeFile(join(root, 'README.md'), '# Fixture conventions\n')
  const { ctx, requests } = await createLoopHost(root, async (options) => {
    const assessment = judgeResponse(options)
    return assessment ?? { summary: 'Compiled source' }
  })
  const store = new SqliteStore(':memory:')
  const config = ConfigSchema.parse({
    ...example,
    agentPreset: 'fixture',
    dataRoot: join(root, 'data'),
    wikiRoot: join(root, 'wiki'),
    repositories: [
      { ...example.repositories[0], repoId: '44', localPath: root },
    ],
  })
  const wiki = new Wiki(
    config.wikiRoot,
    store,
    { maxBytes: 8192, pageSize: 2, exclusive: true },
    new ProjectCatalog(config.dataRoot, config.wikiRoot, store),
  )
  try {
    await archive(config.wikiRoot, '44', 'uploads/source.md', '# Source\n')
    const id = new WikiTasks(store, config).submit('44', 'upload', {
      kind: 'upload',
      rawPath: 'uploads/source.md',
      sourceDigest: digest('# Source\n'),
    })
    const index = new WikiIndex(
      store,
      wiki,
      {
        model: 'fixture',
        async embed() {
          return [1, 0]
        },
      },
      { maxRows: 2, maxBytes: store.maxRecordBytes, dimensions: 2, topK: 1 },
    )
    const stages = createStages(
      ctx,
      config,
      store,
      new GitHubApi('http://127.0.0.1', async () => 'fixture', 4096),
      wiki,
      index,
      async () => 'fixture',
    )
    expect(
      (
        await stages.writing_wiki!(
          store.task(id)!,
          new AbortController().signal,
        )
      ).kind,
    ).toBe('advance')
    expect(requests).toHaveLength(2)
    expect(
      requests.every(
        (request: { model: string }) => request.model === 'fixture',
      ),
    ).toBe(true)
    const page = wiki.listPage('44', '', 2).items[0]!
    expect((await wiki.read(page.id))?.body).toContain('Compiled source')
  } finally {
    await ctx.fiber.dispose()
    await wiki.close()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
