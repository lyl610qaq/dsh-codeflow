/** Deployment-owned repository routing, checks and resource limits. */
import { z } from 'zod'
import { Target } from './store.ts'
import { EvaluationPolicy } from './evaluation/policy.ts'
const positive = z.number().int().positive()
export const CheckProfile = z.object({
  prepare: z.array(z.string().min(1)).min(1).optional(),
  compile: z.array(z.string().min(1)).min(1),
  unit: z.array(z.string().min(1)).min(1),
  timeoutMs: positive,
  outputBytes: positive,
  graceMs: positive,
})
export type CheckProfile = z.infer<typeof CheckProfile>
export const ConfigSchema = z
  .object({
    dataRoot: z.string().min(1),
    wikiRoot: z.string().min(1),
    repositories: z
      .array(
        Target.extend({
          localPath: z.string().min(1),
          gitRemote: z.string().min(1).optional(),
          checks: CheckProfile,
          verificationProfiles: z
            .record(z.string().min(1), CheckProfile)
            .default({}),
          documents: z.array(z.string()).default(['README.md']),
          knowledgeManifest: z.string().min(1).optional(),
          retrievalReferenceFile: z
            .string()
            .min(1)
            .refine(
              (value) =>
                !/^[a-z][a-z\d+.-]*:/i.test(value) ||
                /^[a-z]:[\\/]/i.test(value),
              'retrievalReferenceFile must be a local deployment file',
            )
            .optional(),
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
      intakeTimeoutMs: positive.max(9999).default(8000),
    }),
    github: z.object({
      triggerMode: z.enum(['legacy', 'webhook']).default('legacy'),
      delivery: z
        .object({
          maxRecords: positive.default(10000),
          maxBytes: positive.default(33554432),
          retentionMs: positive.default(604800000),
          maxAttempts: positive.default(5),
          initialBackoffMs: positive.default(5000),
          maxBackoffMs: positive.default(900000),
        })
        .prefault({}),
      sourceIds: z.array(z.string().min(1)).min(1),
      credentialRef: z.string().min(1),
      apiUrl: z.url().default('https://api.github.com'),
      maxBytes: positive,
      issueWatch: z
        .object({
          enabled: z.boolean().default(false),
          intervalMs: positive.default(60000),
          overlapMs: positive.default(120000),
          rescanIntervalMs: positive.default(3600000),
          maxPagesPerSweep: positive.default(20),
          maxIssuesPerSweep: positive.min(100).default(2000),
          requestTimeoutMs: positive.default(15000),
          retryLimit: z.number().int().nonnegative().default(5),
          maxBackoffMs: positive.min(60000).default(900000),
        })
        .prefault({}),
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
    evaluation: EvaluationPolicy.prefault({}),
    wikiDisclosure: z
      .object({
        overviewBytes: positive.default(6000),
        moduleBytes: positive.default(12000),
        detailBytes: positive.default(16000),
        totalBytes: positive.default(48000),
        maxReads: positive.default(8),
        maxPagesPerBuild: positive.default(128),
        maxSourceBytes: positive.default(262144),
        maxBuildBytes: positive.default(4194304),
        snapshotPollMs: positive.default(300000),
        snapshotHistory: positive.default(10),
        snapshotBytes: positive.default(268435456),
      })
      .prefault({}),
    wikiWeb: z
      .object({
        access: z
          .enum(['disabled', 'local-owner', 'host-owner'])
          .default('disabled'),
        singleOwner: z.boolean().default(false),
      })
      .default({ access: 'disabled', singleOwner: false }),
    wikiLimits: z
      .object({
        requests: positive.default(8),
        inflightBytes: positive.default(2097152),
        requestBytes: positive.default(262144),
        queuedWritesPerProject: positive.default(16),
        queuedJobs: positive.default(256),
        historyVersions: positive.default(50),
        scanFilesPerBatch: positive.default(32),
        scanBytesPerBatch: positive.default(1048576),
        operationTimeoutMs: positive.default(30000),
        allowedUploadExtensions: z
          .array(z.string().regex(/^\.[a-z0-9]+$/))
          .min(1)
          .default(['.md', '.txt', '.json', '.log']),
      })
      .prefault({}),
  })
  .superRefine((config, context) => {
    const { triggerMode, delivery, sourceIds, issueWatch } = config.github
    if (delivery.maxBackoffMs < delivery.initialBackoffMs)
      context.addIssue({
        code: 'custom',
        message: 'github.delivery.maxBackoffMs must cover initialBackoffMs',
      })
    if (triggerMode === 'webhook') {
      if (delivery.maxBytes < 4096)
        context.addIssue({
          code: 'custom',
          message:
            'github.delivery.maxBytes must fit a delivery and its replay record (4096 bytes)',
        })
      if (config.github.credentialRef === config.webhook.secretRef)
        context.addIssue({
          code: 'custom',
          message:
            'Use a separate Webhook signing secret and GitHub API credential',
        })
      if (issueWatch.enabled)
        context.addIssue({
          code: 'custom',
          message: 'Disable github.issueWatch.enabled in webhook mode',
        })
      const routes = config.repositories.filter((r) =>
        sourceIds.includes(r.sourceId),
      )
      if (
        !routes.length ||
        sourceIds.some((id) => !routes.some((r) => r.sourceId === id)) ||
        config.repositories.some(
          (r) => !routes.some((g) => g.repoId === r.repoId),
        ) ||
        new Set(routes.map((r) => r.repoId)).size !== routes.length ||
        new Set(routes.map((r) => r.projectId)).size !== routes.length
      )
        context.addIssue({
          code: 'custom',
          message:
            'Webhook mode requires a unique GitHub route for every project and repository',
        })
    }
    if (config.evaluation.reportBytes > config.limits.maxRecordBytes)
      context.addIssue({
        code: 'custom',
        message: 'maxRecordBytes must fit evaluation.reportBytes',
      })
    if (config.wikiWeb.access === 'local-owner' && !config.wikiWeb.singleOwner)
      context.addIssue({
        code: 'custom',
        message: 'local-owner requires singleOwner=true',
      })
    if (config.wikiLimits.inflightBytes < config.wikiLimits.requestBytes)
      context.addIssue({
        code: 'custom',
        message: 'inflightBytes must fit requestBytes',
      })
    const repos = new Map<string, string>()
    for (const repo of config.repositories) {
      const identity = JSON.stringify([
        repo.localPath,
        repo.branch,
        repo.repository,
      ])
      if (repos.has(repo.repoId) && repos.get(repo.repoId) !== identity)
        context.addIssue({
          code: 'custom',
          message: 'Conflicting checkout for repoId ' + repo.repoId,
        })
      repos.set(repo.repoId, identity)
    }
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
