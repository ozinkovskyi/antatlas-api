// ATL-016 — Job payload schema for EXTRACT_DEPENDENCIES.

import { z } from "zod";

export const ExtractDependenciesPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    parentRequestId: z.string().nullable().optional(),
  });

export type ExtractDependenciesPayload = z.infer<typeof ExtractDependenciesPayloadSchema>;
