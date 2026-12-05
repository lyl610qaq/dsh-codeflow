/** Versioned bounded scan checkpoints share the SQLite record byte limit. */
import { z } from 'zod'
export const WatchState = z.object({
  version: z.literal(1),
  sourceId: z.string(),
  projectId: z.string(),
  watermark: z.string().nullable(),
  sweep: z
    .object({
      phase: z.enum(['fetching', 'complete']),
      startedAt: z.string(),
      query: z.string(),
      next: z.string().nullable(),
      fullScan: z.boolean(),
    })
    .nullable(),
  lastSuccessAt: z.string().nullable(),
  lastFullScanAt: z.string().nullable(),
  nextPollAt: z.number(),
  failures: z.number().int().nonnegative(),
  lastError: z.object({ code: z.string(), message: z.string() }).nullable(),
  halted: z.boolean().default(false),
})
export type WatchState = z.infer<typeof WatchState>
