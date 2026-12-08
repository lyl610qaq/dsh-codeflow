import { expect, test } from 'vitest'
import { createRequire } from 'node:module'
import manifest from '../package.json'

const require = createRequire(
  new URL(
    '../../../dsh-multiagent/deepseek-harness/package.json',
    import.meta.url,
  ),
)
const semver = require('semver')

test('supports the installed desktop runtime and the development runtime', () => {
  for (const version of [
    '0.2.2-rc.5',
    '0.2.3-alpha.2',
    '0.2.3-alpha.3',
    '0.2.3-alpha.4',
  ]) {
    expect(
      semver.satisfies(version, manifest.engines.dsh, {
        includePrerelease: true,
      }),
      version,
    ).toBe(true)
    for (const [name, range] of Object.entries(manifest.peerDependencies)) {
      if (name.startsWith('@deepseek-ai/dsh-'))
        expect(
          semver.satisfies(version, range, { includePrerelease: true }),
          name,
        ).toBe(true)
    }
  }
  expect(
    semver.satisfies('4.1.0', manifest.peerDependencies['@deepseek-ai/cordis']),
  ).toBe(true)
  expect(
    semver.satisfies(
      '4.2.0-alpha.3',
      manifest.peerDependencies['@deepseek-ai/cordis'],
      { includePrerelease: true },
    ),
  ).toBe(true)
  expect(semver.satisfies('24.21.0', manifest.engines.node)).toBe(true)
  expect(
    semver.satisfies('0.2.2-rc.4', manifest.engines.dsh, {
      includePrerelease: true,
    }),
  ).toBe(false)
})
