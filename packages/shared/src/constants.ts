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
  BUILD_ARCHITECTURE: "build-architecture",
  SEND_SLACK_ALERT: "send-slack-alert",
  NIGHTLY_FULL_SYNC: "nightly-full-sync",
  GENERATE_DOCS: "generate-docs",
} as const;

// Sync job statuses
export const SYNC_STATUS = {
  ACTIVE: "active",
  DONE: "done",
  FAILED: "failed",
} as const;

export const SYNC_STALE_MINUTES = 10;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
export type JobName = (typeof JOBS)[keyof typeof JOBS];
export type SyncStatus = (typeof SYNC_STATUS)[keyof typeof SYNC_STATUS];
export type FreshnessScore = "fresh" | "drifting" | "stale" | "dead";
