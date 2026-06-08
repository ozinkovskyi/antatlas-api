// ATL-016 — Job payload schema for BUILD_ARCHITECTURE.
//
// ATL-058 — `parentSyncJobId` is forwarded from `extractDependencies` and
// re-forwarded to the chain's `linkDocsToCode` enqueue so the entire
// post-GitHub-ingest chain shares the same sync_jobs row owner.

import { z } from "zod";

export const BuildArchitecturePayloadSchema = z
  .object({
    orgId: z.string().min(1),
    parentSyncJobId: z.string().optional(),
    parentRequestId: z.string().nullable().optional(),
  });

export type BuildArchitecturePayload = z.infer<typeof BuildArchitecturePayloadSchema>;
