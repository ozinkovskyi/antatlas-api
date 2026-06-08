// ATL-016 — Job payload schema for WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE.

import { z } from "zod";

export const WriteProposalDraftToConfluencePayloadSchema = z
  .object({
    orgId: z.string().min(1),
    proposalId: z.string(),
    parentRequestId: z.string().nullable().optional(),
  });

export type WriteProposalDraftToConfluencePayload = z.infer<
  typeof WriteProposalDraftToConfluencePayloadSchema
>;
