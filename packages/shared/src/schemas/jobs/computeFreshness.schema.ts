// ATL-016 — Job payload schema for COMPUTE_FRESHNESS.
//
// Two callsite shapes converge here: chain-hop (triggerJobId in jobId)
// and targeted single-page recompute (pageIds.length === 1, pageId in
// jobId). The payload itself just carries optional pageIds + the
// advanceSyncStage flag for org-wide refreshes.
//
// ATL-058 — `parentSyncJobId` is forwarded from `linkDocsToCode` when the
// run is part of an org-wide refresh chain. `wrapWithLifecycle` reads this
// to scope its safety-net terminal write; side-channel runs (webhook,
// mark-updated, settings change) omit the field and the wrapper no-ops.

import { z } from "zod";

export const ComputeFreshnessPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    pageIds: z.array(z.string()).optional(),
    advanceSyncStage: z.boolean().optional(),
    parentSyncJobId: z.string().optional(),
    parentRequestId: z.string().nullable().optional(),
  });

export type ComputeFreshnessPayload = z.infer<typeof ComputeFreshnessPayloadSchema>;
