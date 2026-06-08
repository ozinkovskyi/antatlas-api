// ATL-016 — Job payload schema for PROCESS_PUSH_EVENT.
//
// Includes the PushCommit nested shape (parsed from the GitHub webhook
// at the route boundary; raw body is trimmed before enqueue per the
// trust invariant in route comments). NO content / NO diff / NO body
// — only metadata + path lists.

import { z } from "zod";

export const CommitKindSchema = z.enum([
  "feat",
  "fix",
  "refactor",
  "chore",
  "docs",
  "style",
  "test",
  "build",
  "ci",
  "perf",
  "revert",
  "other",
]);

export type CommitKind = z.infer<typeof CommitKindSchema>;

export const PushCommitSchema = z
  .object({
    sha: z.string(),
    parentSha: z.string().nullable().optional(),
    authorLogin: z.string().nullable().optional(),
    authorName: z.string().nullable().optional(),
    authoredAt: z.string(),
    commitKind: CommitKindSchema.nullable().optional(),
    commitHeadline: z.string().nullable().optional(),
    addedPaths: z.array(z.string()),
    removedPaths: z.array(z.string()),
    modifiedPaths: z.array(z.string()),
  });

export type PushCommit = z.infer<typeof PushCommitSchema>;

export const ProcessPushEventPayloadSchema = z
  .object({
    orgId: z.string().min(1),
    repoId: z.string(),
    ref: z.string(),
    beforeSha: z.string().nullable().optional(),
    afterSha: z.string(),
    commits: z.array(PushCommitSchema),
    parentRequestId: z.string().nullable().optional(),
  });

export type ProcessPushEventPayload = z.infer<typeof ProcessPushEventPayloadSchema>;
