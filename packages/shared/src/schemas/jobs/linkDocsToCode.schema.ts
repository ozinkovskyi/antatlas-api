// ATL-016 — Job payload schema for LINK_DOCS_TO_CODE.
//
// ATL-058 — `parentSyncJobId` is forwarded from the upstream chain link
// (`ingestConfluence` or `buildArchitecture`) when the run is part of an
// org-wide refresh. `wrapWithLifecycle` reads this to scope its safety-net
// terminal write; side-channel runs (Confluence webhook → targeted relink)
// omit the field and the wrapper becomes a no-op.

import { z } from "zod";

export const LinkDocsToCodePayloadSchema = z
  .object({
    orgId: z.string().min(1),
    pageIds: z.array(z.string()).optional(),
    advanceSyncStage: z.boolean().optional(),
    parentSyncJobId: z.string().optional(),
    parentRequestId: z.string().nullable().optional(),
  });

export type LinkDocsToCodePayload = z.infer<typeof LinkDocsToCodePayloadSchema>;
