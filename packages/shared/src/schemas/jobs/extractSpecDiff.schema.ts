// ATL-016 — Job payload schema for EXTRACT_SPEC_DIFF.

import { z } from "zod";

export const ExtractSpecDiffPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    repoId: z.string(),
    eventId: z.string(),
    specPath: z.string(),
    beforeSha: z.string().nullable().optional(),
    afterSha: z.string(),
    parentRequestId: z.string().nullable().optional(),
  });

export type ExtractSpecDiffPayload = z.infer<typeof ExtractSpecDiffPayloadSchema>;
