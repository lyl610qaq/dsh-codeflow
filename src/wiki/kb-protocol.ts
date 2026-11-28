/** JSON requests carry the editor's observed revision and retry identity. */
import { z } from 'zod'
export const Revision = z.object({
  expectedDigest: z.string().nullable(),
  operationId: z.string().min(1).max(128),
})
export const SaveDocument = Revision.extend({
  path: z.string().min(1),
  text: z.string(),
})
export const ResolveConflict = Revision.extend({
  candidateId: z.string(),
  decision: z.object({
    kind: z.enum(['accept', 'merge', 'reject']),
    text: z.string().optional(),
    reason: z.string().optional(),
  }),
})
