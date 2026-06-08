// ATL-016 — Job payload schema for LINK_DOCS_TO_CODE.

import { z } from "zod";

export const LinkDocsToCodePayloadSchema = z
  .object({
    orgId: z.string().min(1),
    pageIds: z.array(z.string()).optional(),
    advanceSyncStage: z.boolean().optional(),
    parentRequestId: z.string().nullable().optional(),
  });

export type LinkDocsToCodePayload = z.infer<typeof LinkDocsToCodePayloadSchema>;
