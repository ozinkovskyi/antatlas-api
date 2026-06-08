// ATL-016 — Job payload schema for PROCESS_PR_WEBHOOK.

import { z } from "zod";

export const ProcessPRWebhookPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    repoId: z.string(),
    prNumber: z.number(),
    prTitle: z.string(),
    prAuthor: z.string(),
    mergedAt: z.string(),
    changedFiles: z.array(
      z
        .object({
          filename: z.string(),
          additions: z.number(),
          deletions: z.number(),
        })
        .strict(),
    ),
    parentRequestId: z.string().nullable().optional(),
  });

export type ProcessPRWebhookPayload = z.infer<typeof ProcessPRWebhookPayloadSchema>;
