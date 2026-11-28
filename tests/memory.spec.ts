import { test, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { SqliteStore } from '../src/sqlite-store.ts'
import { Wiki } from '../src/wiki/provider.ts'
test('cold startup stays within a fixed heap while historical payload exceeds it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lylflow-memory-'))
  try {
    const database = join(directory, 'store.sqlite')
    const store = new SqliteStore(database, 131072)
    for (let n = 0; n < 1200; n++)
      store.put('tasks', String(n), {
        id: String(n),
        state: 'completed',
        revision: 0,
        attempts: 0,
        nextAt: 0,
        evidence: {},
        target: {
          sourceId: 'test',
          projectId: '45',
          repoId: '45',
          repository: 'o/r',
          branch: 'main',
        },
        input: {
          sourceProjectId: '45',
          externalRequirementId: String(n),
          revision: '1',
          deliveryKey: String(n),
          title: 'old',
          body: 'x'.repeat(65536),
          sourceUrl: 'https://example.com',
        },
      })
    const wiki = new Wiki(directory, store, {
      maxBytes: 4096,
      pageSize: 8,
      exclusive: true,
    })
    await wiki.write('projects/repo-44/sources/a', 'A', 'small project')
    store.put('vectors:44', 'projects/repo-44/sources/a', {
      id: 'projects/repo-44/sources/a',
      digest: (await wiki.read('projects/repo-44/sources/a'))!.digest,
      model: 'test',
      generation: 1,
      vector: [1, 0],
    })
    store.close()
    const url = pathToFileURL(join(process.cwd(), 'lib/sqlite-store.js')).href
    const script =
      'import {SqliteStore} from ' +
      JSON.stringify(url) +
      ';import {Wiki} from ' +
      JSON.stringify(
        pathToFileURL(join(process.cwd(), 'lib/wiki/provider.js')).href,
      ) +
      ';import {WikiIndex} from ' +
      JSON.stringify(
        pathToFileURL(join(process.cwd(), 'lib/wiki/vector-index.js')).href,
      ) +
      ';const store=new SqliteStore(' +
      JSON.stringify(database) +
      ');const wiki=new Wiki(' +
      JSON.stringify(directory) +
      ',store,{maxBytes:4096,pageSize:8,exclusive:true});const index=new WikiIndex(store,wiki,{model:"test",async embed(){return [1,0]}},{maxRows:8,maxBytes:1048576,dimensions:2,topK:1});const hits=await index.search("44","q",new AbortController().signal);console.log(JSON.stringify({hits,pending:store.pendingIds(1),rss:process.resourceUsage().maxRSS}));store.close()'
    const result = spawnSync(
      process.execPath,
      ['--max-old-space-size=48', '--input-type=module', '-e', script],
      { encoding: 'utf8', timeout: 15000 },
    )
    expect(result.status, result.stderr).toBe(0)
    const report = JSON.parse(result.stdout)
    expect(report.pending).toEqual([])
    expect(report.hits[0].id).toBe('projects/repo-44/sources/a')
    console.log(
      'Cold-start fixture: history 75 MiB, heap cap 48 MiB, peak RSS KiB',
      report.rss,
    )
    expect(report.rss).toBeLessThan(256 * 1024)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 30000)
