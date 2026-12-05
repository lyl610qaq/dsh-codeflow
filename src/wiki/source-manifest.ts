/** Validated, repository-relative source lists and commit-specific citations. */
import { z } from 'zod'
export const SourcePath = z
  .string()
  .min(1)
  .refine(
    (path) =>
      path === '.mvn/wrapper/maven-wrapper.properties' ||
      (!/^[/.\\]|[\\:\x00]/.test(path) &&
        !path
          .split('/')
          .some((part) => !part || part === '..' || part === '.')),
  )
export const SourceRef = z
  .object({
    repoId: z.string().regex(/^\d+$/),
    commit: z.string().regex(/^[a-f0-9]{40,64}$/),
    path: SourcePath,
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine((ref) => ref.endLine >= ref.startLine)
export type SourceRef = z.infer<typeof SourceRef>
export const KnowledgeManifest = z
  .object({
    version: z.literal(1),
    repoId: z.string().regex(/^\d+$/),
    overviewPage: z.literal('concepts/project-overview'),
    modules: z
      .array(
        z.object({
          id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
          title: z.string().min(1),
          summary: z.string().min(1).optional(),
          sources: z.array(SourcePath).min(1),
          tests: z.array(SourcePath),
        }),
      )
      .min(1),
    exclude: z.array(z.string()),
  })
  .superRefine((value, ctx) => {
    const ids = new Set<string>()
    for (const module of value.modules) {
      if (ids.has(module.id))
        ctx.addIssue({
          code: 'custom',
          message: 'Duplicate module ID ' + module.id,
        })
      ids.add(module.id)
      const paths = [...module.sources, ...module.tests]
      if (new Set(paths).size !== paths.length)
        ctx.addIssue({
          code: 'custom',
          message: 'Duplicate module path ' + module.id,
        })
    }
  })
export type KnowledgeManifest = z.infer<typeof KnowledgeManifest>

/** Reject deployment files before considering any allowed source extension. */
export function sourceAllowed(path: string, excludes: string[] = []): boolean {
  if (!SourcePath.safeParse(path).success) return false
  if (path === '.mvn/wrapper/maven-wrapper.properties') return true
  if (
    /^(?:config|data|target)\/|(^|\/)(?:\.env[^/]*|\.git|\.codegraph|\.worktrees)(?:\/|$)|\.(?:properties|log)$/i.test(
      path,
    )
  )
    return false
  for (const glob of excludes) {
    const expression = glob
      .split('**')
      .map((part) =>
        part
          .split('*')
          .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('[^/]*'),
      )
      .join('.*')
    if (new RegExp('^(?:' + expression + ')$').test(path)) return false
  }
  return (
    path === 'pom.xml' ||
    path === '.mvn/wrapper/maven-wrapper.properties' ||
    /\.(?:java|xml|sql|html|css|js|ts|tsx|jsx|md)$/i.test(path)
  )
}
