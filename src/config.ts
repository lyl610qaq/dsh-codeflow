/** Deployment-owned repository routing, checks and resource limits. */
import { z } from 'zod'
import { Target } from './store.ts'
const positive = z.number().int().positive()
const CheckProfile = z.object({
  compile: z.array(z.string().min(1)).min(1),
  unit: z.array(z.string().min(1)).min(1),
  timeoutMs: positive,
  outputBytes: positive,
  graceMs: positive,
})
export const ConfigSchema = z
  .object({
    dataRoot: z.string().min(1),
    wikiRoot: z.string().min(1),
    repositories: z
      .array(
        Target.extend({
          localPath: z.string().min(1),
          checks: CheckProfile,
          documents: z.array(z.string()).default(['README.md']),
        }),
      )
      .min(1),
    operatorSessionIds: z.array(z.string().min(1)).min(1),
    webhook: z.object({
      path: z.string().startsWith('/'),
      secretRef: z.string().min(1),
      maxBody: positive,
      maxRequests: positive,
      maxBytes: positive,
      label: z.string().default('dsh:implement'),
    }),
    github: z.object({
      sourceIds: z.array(z.string().min(1)).min(1),
      credentialRef: z.string().min(1),
      apiUrl: z.url().default('https://api.github.com'),
      maxBytes: positive,
    }),
    embedding: z.object({
      url: z.url(),
      model: z.string().min(1),
      credentialRef: z.string().min(1),
      dimensions: positive,
      maxBytes: positive,
      timeoutMs: positive,
    }),
    limits: z.object({
      sqliteCacheKiB: positive,
      maxStages: positive,
      pollMs: positive,
      repairLimit: z.number().int().nonnegative(),
      maxRecordBytes: positive,
      pageRows: positive,
      pageBytes: positive,
      contextFiles: positive,
      contextBytes: positive,
      wikiBytes: positive,
      topK: positive,
    }),
    agentPreset: z.string().min(1),
    implementationTools: z.array(z.string().min(1)).min(1),
    exclusiveWiki: z.boolean().default(false),
  })
  .superRefine((config, context) => {
    if (config.webhook.maxBytes < config.webhook.maxBody)
      context.addIssue({
        code: 'custom',
        message: 'webhook.maxBytes must fit maxBody',
      })
    if (config.limits.pageBytes < config.limits.maxRecordBytes)
      context.addIssue({
        code: 'custom',
        message: 'pageBytes must fit maxRecordBytes',
      })
    const keys = new Set<string>()
    for (const repo of config.repositories) {
      const key = repo.sourceId + '/' + repo.projectId
      if (keys.has(key))
        context.addIssue({
          code: 'custom',
          message: 'Duplicate source project route ' + key,
        })
      keys.add(key)
    }
  })
export type Config = z.infer<typeof ConfigSchema>
