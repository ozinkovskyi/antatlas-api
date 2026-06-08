// ATL-016 — Job payload schema for SEND_SLACK_ALERT.

import { z } from "zod";

export const SendSlackAlertPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    pageId: z.string(),
    previousScore: z.string(),
    newScore: z.string(),
    prNumber: z.number(),
    prTitle: z.string(),
    parentRequestId: z.string().nullable().optional(),
  });

export type SendSlackAlertPayload = z.infer<typeof SendSlackAlertPayloadSchema>;
