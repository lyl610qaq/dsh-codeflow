/** Durable task vocabulary, validated when crossing persistence. */
import { z } from 'zod'
export const Submission = z.object({
  sourceProjectId: z.string().min(1),
  externalRequirementId: z.string().min(1),
  revision: z.string().min(1),
  deliveryKey: z.string().min(1),
  title: z.string().min(1),
  body: z.string(),
  sourceUrl: z.url(),
})
export type RequirementSubmission = z.infer<typeof Submission>
export const Target = z.object({
  sourceId: z.string().min(1),
  projectId: z.string().min(1),
  repoId: z.string().regex(/^\d+$/),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  branch: z.string().min(1),
})
export type Route = z.infer<typeof Target>
export const State = z.enum([
  'queued',
  'planning',
  'implementing',
  'verifying',
  'publishing',
  'awaiting_merge',
  'writing_wiki',
  'indexing',
  'completed',
  'blocked',
  'cancelled',
])
export type State = z.infer<typeof State>
export const Task = z.object({
  id: z.string(),
  target: Target,
  input: Submission,
  state: State,
  revision: z.number().int(),
  attempts: z.number().int().nonnegative(),
  resumeAt: State.optional(),
  evidence: z.record(z.string(), z.unknown()),
  error: z.string().optional(),
  nextAt: z.number(),
})
export type Task = z.infer<typeof Task>
