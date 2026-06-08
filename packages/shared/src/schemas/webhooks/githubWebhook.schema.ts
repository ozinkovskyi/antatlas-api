// ATL-016 — GitHub webhook body schemas (4 event types).
//
// Validates only the fields the API webhook route actually reads. GitHub
// adds new fields constantly; using the default `z.object` (permissive)
// keeps us robust to additive changes. Removal of a field we depend on
// → ZodError → 400 reply + structured log — the failure mode we WANT
// to catch loudly.
//
// Mirrors `packages/shared/src/types/github.ts` interfaces. Discriminated
// helper at the bottom lets the route call a single `.parse()` per event
// type without separate imports.

import { z } from "zod";

// External-payload philosophy: validate only the fields the route actually
// reads. GitHub adds + removes optional fields constantly; over-specifying
// creates spurious 400s for valid webhooks. Trust-boundary value = "field
// we depend on is present and well-typed", NOT "every documented field
// is also there".

// ─── installation ─────────────────────────────────────────────────────
export const GitHubInstallationPayloadSchema = z.object({
  action: z.string(),
  installation: z.object({
    id: z.number(),
    account: z
      .object({
        login: z.string().optional(),
        type: z.string().optional(),
      })
      .optional(),
    permissions: z.record(z.string()).optional(),
  }),
});

export type GitHubInstallationPayload = z.infer<typeof GitHubInstallationPayloadSchema>;

// ─── installation_repositories ────────────────────────────────────────
export const GitHubInstallationRepositoriesPayloadSchema = z.object({
  action: z.string(),
  installation: z.object({ id: z.number() }),
  repositories_added: z
    .array(
      z.object({
        id: z.number(),
        name: z.string(),
        full_name: z.string(),
        private: z.boolean().optional(),
      }),
    )
    .default([]),
  repositories_removed: z
    .array(
      z.object({
        id: z.number(),
        name: z.string(),
        full_name: z.string(),
      }),
    )
    .default([]),
});

export type GitHubInstallationRepositoriesPayload = z.infer<
  typeof GitHubInstallationRepositoriesPayloadSchema
>;

// ─── pull_request ─────────────────────────────────────────────────────
export const GitHubPullRequestPayloadSchema = z.object({
  action: z.string(),
  number: z.number(),
  pull_request: z.object({
    title: z.string(),
    user: z.object({ login: z.string() }),
    merged: z.boolean(),
    merged_at: z.string().nullable().optional(),
    base: z
      .object({
        repo: z
          .object({ id: z.number().optional(), full_name: z.string().optional() })
          .optional(),
      })
      .optional(),
  }),
  repository: z.object({
    id: z.number(),
    name: z.string(),
    full_name: z.string(),
  }),
});

export type GitHubPullRequestPayload = z.infer<typeof GitHubPullRequestPayloadSchema>;

// ─── push ─────────────────────────────────────────────────────────────
export const GitHubPushCommitSchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  message: z.string().optional(),
  author: z.object({
    name: z.string().optional(),
    email: z.string().optional(),
    username: z.string().optional(),
  }),
  added: z.array(z.string()).optional(),
  removed: z.array(z.string()).optional(),
  modified: z.array(z.string()).optional(),
});

export type GitHubPushCommit = z.infer<typeof GitHubPushCommitSchema>;

export const GitHubPushPayloadSchema = z.object({
  ref: z.string(),
  before: z.string(),
  after: z.string(),
  created: z.boolean().optional(),
  deleted: z.boolean().optional(),
  forced: z.boolean().optional(),
  commits: z.array(GitHubPushCommitSchema),
  head_commit: GitHubPushCommitSchema.nullable(),
  repository: z.object({
    id: z.number(),
    name: z.string(),
    full_name: z.string(),
  }),
});

export type GitHubPushPayload = z.infer<typeof GitHubPushPayloadSchema>;
