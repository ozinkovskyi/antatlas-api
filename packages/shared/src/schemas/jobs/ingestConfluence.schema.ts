// ATL-016 — Job payload schema for INGEST_CONFLUENCE.

import { z } from "zod";

export const IngestConfluencePayloadSchema = z
  .object({
    orgId: z.string().min(1),
    parentRequestId: z.string().nullable().optional(),
  });

export type IngestConfluencePayload = z.infer<typeof IngestConfluencePayloadSchema>;
