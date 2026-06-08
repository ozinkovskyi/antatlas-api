// ATL-016 — Job payload schema for GENERATE_DOC_UPDATE_DRAFT.

import { z } from "zod";

export const GenerateDocUpdateDraftPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    proposalId: z.string(),
    parentRequestId: z.string().nullable().optional(),
  });

export type GenerateDocUpdateDraftPayload = z.infer<typeof GenerateDocUpdateDraftPayloadSchema>;
