// ATL-016 — Job payload schema for GENERATE_DOCS.

import { z } from "zod";

export const GenerateDocsPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    spaceId: z.string(),
    // Tests + worker callers pass `null` for unset optionals; allow it.
    parentPageId: z.string().nullable().optional(),
    serviceNodeIds: z.array(z.string()).nullable().optional(),
    dryRun: z.boolean().nullable().optional(),
    parentRequestId: z.string().nullable().optional(),
  });

export type GenerateDocsPayload = z.infer<typeof GenerateDocsPayloadSchema>;
