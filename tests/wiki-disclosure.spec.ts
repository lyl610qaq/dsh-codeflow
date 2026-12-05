import { expect, test } from 'vitest'
import { compileDisclosure } from '../src/wiki/disclosure.ts'
import { KnowledgeManifest, SourceRef } from '../src/wiki/source-manifest.ts'

test('overview links to modules and modules link to evidence without copying source bodies', () => {
  const manifest = KnowledgeManifest.parse({
    version: 1,
    repoId: '44',
    overviewPage: 'concepts/project-overview',
    modules: [
      { id: 'app', title: 'Application', sources: ['src/App.java'], tests: [] },
    ],
    exclude: [],
  })
  const ref = SourceRef.parse({
    repoId: '44',
    commit: 'a'.repeat(40),
    path: 'src/App.java',
    startLine: 1,
    endLine: 1,
    contentDigest: 'b'.repeat(64),
  })
  const pages = compileDisclosure(
    {
      manifest,
      commit: ref.commit,
      files: [{ text: 'class SecretImplementation {}', ref }],
    },
    { maxPagesPerBuild: 20, maxBuildBytes: 100000, detailBytes: 10000 },
  )
  expect(pages[0]?.body).not.toContain('SecretImplementation')
  expect(pages[0]?.children[0]?.pageId).toBe('projects/repo-44/components/app')
  expect(pages.find((p) => p.level === 1)?.children[0]?.pageId).toMatch(
    /sources\//,
  )
  expect(pages.find((p) => p.level === 2)?.body).toContain(
    'SecretImplementation',
  )
})
