import { Queue } from "bullmq";
import { QUEUES } from "@antatlas/shared";
import { config } from "../config.js";

const connection = {
  host: config.REDIS_HOST,
  port: config.REDIS_PORT,
};

const githubJobOptions = {
  attempts: 3,
  backoff: { type: "exponential", delay: 30_000 }, // 30s → 60s → 120s
};

// 2026-05-14 — defensive guard at the BullMQ enqueue boundary.
//
// Backstory: during the L2 retry sprint a job appeared on
// `bull:github-ingestion` with `syncJobId` set to "<uuid>\nINSERT 0 1".
// The `\nINSERT 0 1` is the trailing output of a psql INSERT command,
// suggesting an operator ran something like
// `psql -c "INSERT ... RETURNING id" | xargs ... redis-cli ...`
// and captured the entire stdout (UUID + newline + status line) as
// the value. No code in the repo can produce this — investigation
// (see docs/backlog/bullmq-corrupt-payload-source.md, 2026-05-14 update)
// concluded the source was external manual ops.
//
// This guard targets the SPECIFIC corruption signature rather than
// enforcing strict UUID-shape on every field. Two reasons:
//   1. The observed corruption is a unique pattern (newline + psql
//      status line). Detecting that pattern catches the bug class.
//   2. Strict UUID-shape would force every test fixture to use real
//      UUIDs everywhere — high friction, low marginal value.
// It does NOT catch the external case (manual operator can bypass
// `validateIngestReposPayload` entirely by talking to redis directly),
// but it adds a cheap, well-tested floor on payload shape that catches
// programming bugs (e.g. accidentally reading `.command` from a pg
// QueryResult instead of `.rows[0].id`).
const POSTGRES_OUTPUT_PATTERN = /\n(INSERT|UPDATE|DELETE|SELECT|COPY|MERGE)\s+\d/;

export interface IngestReposPayload {
  orgId: string;
  installationId: number | bigint;
  repoIds?: string[];
  syncJobId?: string;
  // Some enqueue sites filter the scope to a specific set of GitHub-side
  // repo IDs (BigInt-shaped, conventionally serialized as strings on
  // the wire to avoid JS Number overflow). The corruption pattern check
  // runs on string fields only.
  githubRepoIds?: string[];
}

export class InvalidJobPayloadError extends Error {
  constructor(public readonly field: string, public readonly value: unknown) {
    super(
      `Invalid job payload: field "${field}" looks corrupt ` +
        `(received: ${JSON.stringify(value).slice(0, 80)})`,
    );
    this.name = "InvalidJobPayloadError";
  }
}

function assertNotCorrupt(value: unknown, field: string): void {
  if (typeof value !== "string") return;
  if (POSTGRES_OUTPUT_PATTERN.test(value)) {
    throw new InvalidJobPayloadError(field, value);
  }
}

/**
 * Validate an INGEST_REPOS payload before it lands in Redis. Throws
 * InvalidJobPayloadError when a string field contains the historical
 * `<value>\n<SQL_VERB> <count>` corruption signature — the call site
 * receives a typed exception rather than silently writing garbage that
 * blocks queue processing later.
 *
 * String fields scanned: orgId, repoIds[], syncJobId, githubRepoIds[].
 * Numeric fields (installationId) are not subject to this guard —
 * the corruption class targets stringified output, not numbers.
 */
export function validateIngestReposPayload(p: IngestReposPayload): void {
  assertNotCorrupt(p.orgId, "orgId");
  if (p.repoIds !== undefined) {
    for (const id of p.repoIds) assertNotCorrupt(id, "repoIds[]");
  }
  if (p.syncJobId !== undefined) {
    assertNotCorrupt(p.syncJobId, "syncJobId");
  }
  if (p.githubRepoIds !== undefined) {
    for (const id of p.githubRepoIds) assertNotCorrupt(id, "githubRepoIds[]");
  }
}

export const githubQueue = new Queue(QUEUES.GITHUB_INGESTION, {
  connection,
  defaultJobOptions: githubJobOptions,
});
export const confluenceQueue = new Queue(QUEUES.CONFLUENCE_INGESTION, { connection });
export const freshnessQueue = new Queue(QUEUES.FRESHNESS_COMPUTATION, { connection });
export const webhookQueue = new Queue(QUEUES.WEBHOOK_PROCESSING, { connection });
export const architectureQueue = new Queue(QUEUES.ARCHITECTURE_BUILD, { connection });
export const slackQueue = new Queue(QUEUES.SLACK_ALERTS, { connection });
export const llmQueue = new Queue(QUEUES.LLM_ANALYSIS, { connection });
export const docGenerationQueue = new Queue(QUEUES.DOC_GENERATION, { connection });
