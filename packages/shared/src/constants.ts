// Freshness thresholds (days)
export const FRESHNESS = {
  FRESH_MAX_DAYS: 7,
  DRIFTING_MAX_DAYS: 30,
  STALE_MAX_DAYS: 90,
  // > 90 = "dead"
} as const;

// BullMQ queue names
export const QUEUES = {
  GITHUB_INGESTION: "github-ingestion",
  CONFLUENCE_INGESTION: "confluence-ingestion",
  FRESHNESS_COMPUTATION: "freshness-computation",
  LLM_ANALYSIS: "llm-analysis",
  WEBHOOK_PROCESSING: "webhook-processing",
  SLACK_ALERTS: "slack-alerts",
  ARCHITECTURE_BUILD: "architecture-build",
  DOC_GENERATION: "doc-generation",
} as const;

// BullMQ job names within queues
export const JOBS = {
  INGEST_REPOS: "ingest-repos",
  EXTRACT_DEPENDENCIES: "extract-dependencies",
  INGEST_CONFLUENCE: "ingest-confluence",
  LINK_DOCS_TO_CODE: "link-docs-to-code",
  COMPUTE_FRESHNESS: "compute-freshness",
  PROCESS_PR_WEBHOOK: "process-pr-webhook",
  PROCESS_PUSH_EVENT: "process-push-event",
  PROCESS_CONFLUENCE_PAGE_EVENT: "process-confluence-page-event",
  CLASSIFY_CHANGE: "classify-change",
  EXTRACT_SPEC_DIFF: "extract-spec-diff",
  EXTRACT_DOC_IN_REPO_DIFF: "extract-doc-in-repo-diff",
  BUILD_ARCHITECTURE: "build-architecture",
  SEND_SLACK_ALERT: "send-slack-alert",
  NIGHTLY_FULL_SYNC: "nightly-full-sync",
  GENERATE_DOCS: "generate-docs",
  REAP_RETENTION: "reap-retention",
  // F3 (B2) — enqueued by computeFreshness when a doc transitions → stale.
  // Lives on the LLM_ANALYSIS queue (same as link-docs-to-code) because
  // it shares the per-org docBodyToLLM consent gate and the Claude rate
  // budget.
  GENERATE_DOC_UPDATE_DRAFT: "generate-doc-update-draft",
  // F3 (F1) — enqueued by POST /:id/approve when the env flag is on.
  // Performs the actual Confluence PUT for the drafted body. Lives on
  // the LLM_ANALYSIS queue because the org-lock scope is the same as
  // the drafter, but the job itself does NOT call Claude.
  WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE: "write-proposal-draft-to-confluence",
  // Local-dev safety net: recurring tick that re-enqueues INGEST_REPOS for
  // every connected repo, compensating for missing webhook delivery to
  // localhost. Gated by ENABLE_LOCAL_POLLING_FALLBACK; idempotent against
  // webhook delivery via the repo_change_events unique constraint.
  POLL_ALL_REPOS_FOR_CHANGES: "poll-all-repos-for-changes",
} as const;

// Sync job statuses
export const SYNC_STATUS = {
  ACTIVE: "active",
  DONE: "done",
  FAILED: "failed",
} as const;

export const SYNC_STALE_MINUTES = 10;

// Per-org monthly token quota fallback. `OrganizationSettings.monthlyTokenQuota`
// is nullable — when null, callers resolve to this value (env-overridable).
// Set `DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS=15000000` in .env + restart to
// raise the cap for every org that doesn't have an explicit per-row override.
// 10M = the bundled monthly allowance for the pilot tier; anything beyond
// counts toward overage (overageEnabled / overageRatePer1MMicros).
export const DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS = 10_000_000;

export function getDefaultMonthlyTokenQuota(): number {
  const raw = process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS;
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS;
}

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
export type JobName = (typeof JOBS)[keyof typeof JOBS];
export type SyncStatus = (typeof SYNC_STATUS)[keyof typeof SYNC_STATUS];
export type FreshnessScore = "fresh" | "drifting" | "stale" | "dead";

// P1.2c — category weights drive freshness Filter 2 (relevance).
// See memory project_freshness_decision_logic.md §3 / §9.
// Any change to these values must update the freshness-decision-logic memory
// and re-run the worked-example regression suite (P1.4c).
export const CATEGORY_WEIGHTS = {
  api: 1.0,
  schema: 0.9,
  doc: 0.6,
  other: 0.5,
  config: 0.4,
  infra: 0.3,
  test: 0.1,
} as const;

// Events with category weight ≥ this threshold contribute to freshness drift.
// Below it (e.g. test-only commits at 0.1), the event is recorded but ignored.
export const RELEVANCE_THRESHOLD = 0.4;

// P1.3a — set of SpecChangeType values that demote freshness directly to
// stale (Filter 3 of the freshness algorithm). Anything outside this set is
// non-breaking and contributes only to drifting via the temporal filter.
// Reference: memory project_freshness_decision_logic.md §4.
//
// Stored as an array of string literals so the shared package doesn't have
// to import @prisma/client value-side (only type-side); consumers can either
// `import type { SpecChangeType } from "@prisma/client"` and check by string,
// or treat the constant as a `Set<string>`.
export const BREAKING_SPEC_CHANGES = [
  "endpoint_removed",
  "param_required_added",
  "response_shape_changed",
  "auth_requirement_changed",
  "schema_field_type_changed",
] as const;

export type BreakingSpecChange = (typeof BREAKING_SPEC_CHANGES)[number];

export function isBreakingSpecChange(changeType: string): boolean {
  return (BREAKING_SPEC_CHANGES as readonly string[]).includes(changeType);
}
