// ATL-016 — Job payload schema for EXTRACT_DEPENDENCIES.
//
// ATL-058 — `parentSyncJobId` is forwarded from `ingestRepos` when the
// run is part of an org-wide refresh chain. The handler itself does not
// write terminal state (the chain owner is the API-side `RefreshLifecycle.
// start()` call), but the field is preserved so downstream `buildArchitecture`
// + `linkDocsToCode` keep their lineage to the originating sync_jobs row.

import { z } from "zod";

export const ExtractDependenciesPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    parentSyncJobId: z.string().optional(),
    parentRequestId: z.string().nullable().optional(),
  });

export type ExtractDependenciesPayload = z.infer<typeof ExtractDependenciesPayloadSchema>;
