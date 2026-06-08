// ATL-016 — Job payload schema for INGEST_CONFLUENCE.

import { z } from "zod";

export const IngestConfluencePayloadSchema = z
  .object({
    orgId: z.string().min(1),
    // ATL-057 — when the API route initiated this run via
    // RefreshLifecycle.start(), the syncJobId is passed here so the
    // worker can call refreshLifecycle.advance() / .finish() against
    // the canonical row. Side-channel runs (Confluence webhook
    // triggered targeted recomputes) omit this field; the handler's
    // wrapWithLifecycle helper skips the lifecycle bookkeeping then.
    syncJobId: z.string().optional(),
    parentRequestId: z.string().nullable().optional(),
  });

export type IngestConfluencePayload = z.infer<typeof IngestConfluencePayloadSchema>;
