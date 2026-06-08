// ATL-016 — Job payload schema for PROCESS_CONFLUENCE_PAGE_EVENT.

import { z } from "zod";

export const ConfluencePageEventTypeSchema = z.enum([
  "page_created",
  "page_updated",
  "page_removed",
  "page_archived",
  "page_restored",
  "page_trashed",
]);

export type ConfluencePageEventType = z.infer<typeof ConfluencePageEventTypeSchema>;

export const ProcessConfluencePageEventPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    confluencePageId: z.string(),
    eventType: ConfluencePageEventTypeSchema,
    occurredAt: z.number(),
    parentRequestId: z.string().nullable().optional(),
  });

export type ProcessConfluencePageEventPayload = z.infer<
  typeof ProcessConfluencePageEventPayloadSchema
>;
