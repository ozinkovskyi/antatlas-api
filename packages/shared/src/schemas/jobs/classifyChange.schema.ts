// ATL-016 — Job payload schema for CLASSIFY_CHANGE.

import { z } from "zod";

export const ChangePathKindSchema = z.enum(["added", "removed", "modified", "renamed"]);

export type ChangePathKind = z.infer<typeof ChangePathKindSchema>;

export const ClassifyChangePayloadSchema = z
  .object({
    orgId: z.string().min(1),
    eventId: z.string(),
    paths: z.array(
      z
        .object({
          path: z.string(),
          changeKind: ChangePathKindSchema,
        })
        .strict(),
    ),
    parentRequestId: z.string().nullable().optional(),
  });

export type ClassifyChangePayload = z.infer<typeof ClassifyChangePayloadSchema>;
