/** The production compile path reads one Git commit before publishing one generation. */
import type { Git } from '../git.ts'
import type { Config } from '../config.ts'
import type { Wiki } from './provider.ts'
import { collectSources } from './source-snapshot.ts'
import { compileDisclosure } from './disclosure.ts'
import { WikiSnapshots } from './snapshots.ts'
export async function compileRepositoryWiki(
  git: Git,
  repoId: string,
  manifestPath: string,
  commit: string,
  wiki: Wiki,
  limits: Config['wikiDisclosure'],
  signal: AbortSignal,
) {
  const input = await collectSources(
    git,
    commit,
    manifestPath,
    repoId,
    limits,
    signal,
  )
  const snapshots = new WikiSnapshots(wiki, limits)
  return snapshots.publish(
    repoId,
    input.commit,
    compileDisclosure(input, limits),
    signal,
  )
}
