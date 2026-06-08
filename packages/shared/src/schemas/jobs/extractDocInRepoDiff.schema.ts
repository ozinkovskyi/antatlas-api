// ATL-016 — Job payload schema for EXTRACT_DOC_IN_REPO_DIFF.

import { z } from "zod";
import { ChangePathKindSchema } from "./classifyChange.schema.js";

export const ExtractDocInRepoDiffPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    repoId: z.string(),
    eventId: z.string(),
    filePath: z.string(),
    beforeSha: z.string().nullable().optional(),
    afterSha: z.string(),
    changeKind: ChangePathKindSchema,
    parentRequestId: z.string().nullable().optional(),
  });

export type ExtractDocInRepoDiffPayload = z.infer<typeof ExtractDocInRepoDiffPayloadSchema>;
