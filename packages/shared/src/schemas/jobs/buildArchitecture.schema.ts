// ATL-016 — Job payload schema for BUILD_ARCHITECTURE.

import { z } from "zod";

export const BuildArchitecturePayloadSchema = z
  .object({
    orgId: z.string().min(1),
    parentRequestId: z.string().nullable().optional(),
  });

export type BuildArchitecturePayload = z.infer<typeof BuildArchitecturePayloadSchema>;
