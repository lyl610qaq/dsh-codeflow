/** Stable project page identifiers parsed before publication. */
import { z } from 'zod'

export const PageId = z
  .string()
  .regex(
    /^projects\/repo-\d+\/(sources|components|concepts|decisions|changes)\/[a-z0-9][a-z0-9/-]*$/,
  )
  .brand<'PageId'>()
export type PageId = z.infer<typeof PageId>
