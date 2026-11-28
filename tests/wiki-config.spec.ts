import { expect, test } from 'vitest'
import { ConfigSchema } from '../src/config.ts'
import example from '../config.example.json'

test('management UI defaults to disabled and requires an explicit local owner', () => {
  const { wikiWeb: _web, ...legacy } = example as typeof example & {
    wikiWeb?: unknown
  }
  expect(ConfigSchema.parse(legacy).wikiWeb.access).toBe('disabled')
  expect(() =>
    ConfigSchema.parse({ ...legacy, wikiWeb: { access: 'local-owner' } }),
  ).toThrow()
  expect(
    ConfigSchema.parse({
      ...legacy,
      wikiWeb: { access: 'local-owner', singleOwner: true },
    }).wikiWeb.access,
  ).toBe('local-owner')
})

test('rejects zero capacity and inconsistent routes for the same repository', () => {
  expect(() =>
    ConfigSchema.parse({ ...example, wikiLimits: { requests: 0 } }),
  ).toThrow()
  const repo = example.repositories[0]!
  expect(() =>
    ConfigSchema.parse({
      ...example,
      repositories: [
        repo,
        { ...repo, sourceId: 'other', localPath: repo.localPath + '-other' },
      ],
    }),
  ).toThrow()
})
