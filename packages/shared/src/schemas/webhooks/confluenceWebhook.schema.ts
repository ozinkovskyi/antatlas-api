// ATL-016 — Confluence webhook body schema.
//
// Atlassian webhooks ship a tiny envelope:
//   { event: "<eventType>", page: { id: "..." }, timestamp: <ms> }
// We trim to the minimum the route needs (mirrors the existing
// JSON.parse path at `packages/api/src/routes/confluence.ts:413`).
//
// `event` is read from the body — distinct from the BullMQ payload's
// `eventType` (which uses our internal ConfluencePageEventType enum).

import { z } from "zod";

export const ConfluenceWebhookBodySchema = z.object({
  event: z.string().min(1),
  page: z.object({
    id: z.union([z.string(), z.number()]).optional(),
  }).optional(),
  timestamp: z.number().optional(),
});

export type ConfluenceWebhookBody = z.infer<typeof ConfluenceWebhookBodySchema>;
