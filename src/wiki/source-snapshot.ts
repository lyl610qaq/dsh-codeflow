/** Read the manifest, content and line references exclusively from fixed Git objects. */
import type { Git } from '../git.ts'
import { digest } from '../ids.ts'
import { LylflowError } from '../error.ts'
import {
  KnowledgeManifest,
  SourcePath,
  SourceRef,
  sourceAllowed,
} from './source-manifest.ts'
export interface CollectedSources {
  manifest: KnowledgeManifest
  commit: string
  manifestSource?: {path:string;text:string}
  files: { ref: SourceRef; text: string }[]
}
export async function collectSources(
  git: Git,
  revision: string,
  manifestPath: string,
  repoId: string,
  limits: { maxSourceBytes: number; maxBuildBytes: number },
  signal: AbortSignal,
): Promise<CollectedSources> {
  SourcePath.parse(manifestPath)
  const commit = await git.run(
    ['rev-parse', '--verify', revision + '^{commit}'],
    signal,
  )
  if (!/^[a-f0-9]{40,64}$/.test(commit))
    throw new LylflowError('WIKI_SOURCE', 'Invalid source commit')
  async function read(path: string) {
    SourcePath.parse(path)
    const entry = await git.raw(['ls-tree', '-z', commit, '--', path], signal)
    if (
      !new RegExp(
        '^100(?:644|755) blob [a-f0-9]+\\t' +
          path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
          '\\x00$',
      ).test(entry)
    )
      throw new LylflowError(
        'WIKI_SOURCE_TYPE',
        'Expected a tracked regular file: ' + path,
      )
    const size = Number(
      await git.run(['cat-file', '-s', commit + ':' + path], signal),
    )
    if (!Number.isSafeInteger(size) || size > limits.maxSourceBytes)
      throw new LylflowError(
        'WIKI_SOURCE_LIMIT',
        'Source exceeds byte budget: ' + path,
      )
    const text = await git.raw(['show', commit + ':' + path], signal)
    if (Buffer.byteLength(text) > limits.maxSourceBytes)
      throw new LylflowError(
        'WIKI_SOURCE_LIMIT',
        'Source exceeds byte budget: ' + path,
      )
    if (
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:api[_-]?key|password|secret|access[_-]?token)\s*[:=]\s*["'][^"'\s${}]{8,}["']/i.test(
        text,
      )
    )
      throw new LylflowError(
        'WIKI_SENSITIVE_SOURCE',
        'Sensitive content blocked: ' + path,
      )
    return text
  }
  const manifestText=await read(manifestPath)
  const manifest = KnowledgeManifest.parse(JSON.parse(manifestText))
  if (manifest.repoId !== repoId)
    throw new LylflowError(
      'WIKI_PROJECT_MISMATCH',
      'Manifest repository does not match configured project',
    )
  const paths = [
    ...new Set(
      manifest.modules.flatMap((module) => [
        ...module.sources,
        ...module.tests,
      ]),
    ),
  ].sort()
  let bytes = 0
  const files: CollectedSources['files'] = []
  for (const path of paths) {
    signal.throwIfAborted()
    if (!sourceAllowed(path, manifest.exclude))
      throw new LylflowError('WIKI_SOURCE_EXCLUDED', 'Excluded source: ' + path)
    const text = await read(path)
    bytes += Buffer.byteLength(text)
    if (bytes > limits.maxBuildBytes)
      throw new LylflowError(
        'WIKI_BUILD_LIMIT',
        'Sources exceed build byte budget',
      )
    files.push({
      text,
      ref: SourceRef.parse({
        repoId,
        commit,
        path,
        startLine: 1,
        endLine: text.replace(/\n$/, '').split('\n').length,
        contentDigest: digest(text),
      }),
    })
  }
  return { manifest, commit, files,manifestSource:{path:manifestPath,text:manifestText} }
}
