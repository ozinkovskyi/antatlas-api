// ATL-016 — Job payload schema for INGEST_REPOS.
//
// `.strict()` so drift (a producer adds a field, a consumer doesn't) fails
// loudly with ZodError at the job handler entry instead of silently
// corrupting downstream state.
//
// `parentRequestId` is the ATL-046 trace key carried on every payload;
// `null` when the originating context had no trace (cron, tests).

import { z } from "zod";

export const IngestReposPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    installationId: z.number(),
    syncJobId: z.string().optional(),
    /** Internal Repository.id[] — used by the per-repo "Re-sync" button. */
    repoIds: z.array(z.string()).optional(),
    /** GitHub-side numeric repo ids (as strings — BigInt doesn't JSON-serialize)
     *  for repos that don't yet exist in the DB. */
    githubRepoIds: z.array(z.string()).optional(),
    parentRequestId: z.string().nullable().optional(),
  });

export type IngestReposPayload = z.infer<typeof IngestReposPayloadSchema>;
