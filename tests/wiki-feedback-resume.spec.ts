import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { z } from 'zod'
import example from '../config.example.json'
import { ConfigSchema } from '../src/config.ts'
import { SqliteStore } from '../src/sqlite-store.ts'
import { ProjectCatalog } from '../src/wiki/layout.ts'
import { Wiki } from '../src/wiki/provider.ts'
import { WikiTasks } from '../src/wiki/kb-tasks.ts'
import { WikiIndex } from '../src/wiki/vector-index.ts'
import { archive } from '../src/wiki/project.ts'
import { createStages } from '../src/stages.ts'
import { GitHubApi } from '../src/github/api.ts'
import { digest } from '../src/ids.ts'

test.each([false, true])(
  'feedback resumes only its recorded accepted revision (later edit: %s)',
  async (edited) => {
    const root = await mkdtemp(join(tmpdir(), 'lylflow-feedback-resume-'))
    const ctx = new Context(),
      store = new SqliteStore(':memory:')
    const config = ConfigSchema.parse({
      ...example,
      dataRoot: join(root, 'data'),
      wikiRoot: join(root, 'wiki'),
      repositories: [{ ...example.repositories[0], repoId: '44' }],
    })
    const wiki = new Wiki(
      config.wikiRoot,
      store,
      { maxBytes: 4096, pageSize: 2, exclusive: true },
      new ProjectCatalog(config.dataRoot, config.wikiRoot, store),
    )
    const id = 'projects/repo-44/sources/a'
    try {
      await wiki.write(id, 'A', 'old')
      const old = (await wiki.read(id))!
      const note = 'Correct the page'
      await archive(config.wikiRoot, '44', 'feedback/note.md', note)
      store.put('page-evidence', id, { source: 'raw/original' })
      const taskId = new WikiTasks(store, config).submit('44', 'feedback', {
        kind: 'feedback',
        rawPath: 'feedback/note.md',
        sourceDigest: digest(note),
        pageId: id,
        expectedDigest: old.digest,
      })
      const conflict = await wiki.writeIfRevision(
        id,
        'stale',
        'A',
        'accepted feedback',
        'compile',
      )
      if (conflict.kind !== 'conflict') throw Error('Expected conflict')
      wiki.linkConflict('44', conflict.candidateId, taskId)
      const task = store.task(taskId)!
      store.save(
        {
          ...task,
          state: 'blocked',
          resumeAt: 'writing_wiki',
          evidence: { ...task.evidence, wikiConflict: conflict.candidateId },
          revision: task.revision + 1,
        },
        task.revision,
      )
      await wiki.resolveConflict(
        '44',
        conflict.candidateId,
        { kind: 'accept' },
        old.digest,
        'accept',
      )
      const accepted = (await wiki.read(id))!
      if (edited) await wiki.write(id, 'A', 'later manual edit')
      await wiki.resumeConflicts()
      const resumed = store.task(taskId)!
      if (edited) {
        expect(resumed.state).toBe('blocked')
        expect(store.get('managed-pages', id, z.string())).not.toBe(
          (await wiki.read(id))!.digest,
        )
      } else {
        const index = new WikiIndex(
          store,
          wiki,
          {
            model: 'fixture',
            async embed() {
              return [1, 0]
            },
          },
          {
            maxRows: 2,
            maxBytes: store.maxRecordBytes,
            dimensions: 2,
            topK: 1,
          },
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
          await stages.writing_wiki!(resumed, new AbortController().signal),
        ).toEqual({ kind: 'advance', evidence: { pages: [id] } })
        expect(store.get('managed-pages', id, z.string())).toBe(accepted.digest)
      }
    } finally {
      await wiki.close()
      store.close()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  },
)
