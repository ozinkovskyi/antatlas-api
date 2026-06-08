// ATL-015 — Queue retention sized for BullMQ jobId-based dedup.
//
// Every producer flows through enqueue() (ATL-046) and now also passes
// opts.jobId = deriveJobId({ ... }) per project_job_dedup_keys. BullMQ
// drops duplicate-jobId enqueues only while the original is still in
// Redis — so retention IS the dedup window.
//
// removeOnComplete.age = 24h covers GitHub's webhook retry window (~1h)
// with 24× safety margin and lets operators debug yesterday's incidents.
// count cap 10k prevents Redis bloat at sustained 5 jobs/min (~7200/day).
// removeOnFail.age = 7d keeps failures around for postmortems.

import { Queue } from "bullmq";
import { QUEUES } from "@antatlas/shared";
import { config } from "./config.js";

export const connection = {
  host: config.REDIS_HOST,
  port: config.REDIS_PORT,
};

const defaultJobOptions = {
  attempts: 3,
  backoff: { type: "exponential" as const, delay: 5000 },
  removeOnComplete: { age: 24 * 3600, count: 10_000 },
  removeOnFail: { age: 7 * 24 * 3600, count: 500 },
};

export const githubQueue = new Queue(QUEUES.GITHUB_INGESTION, { connection, defaultJobOptions });
export const confluenceQueue = new Queue(QUEUES.CONFLUENCE_INGESTION, { connection, defaultJobOptions });
export const freshnessQueue = new Queue(QUEUES.FRESHNESS_COMPUTATION, { connection, defaultJobOptions });
export const webhookQueue = new Queue(QUEUES.WEBHOOK_PROCESSING, { connection, defaultJobOptions });
export const llmQueue = new Queue(QUEUES.LLM_ANALYSIS, { connection, defaultJobOptions });
export const slackQueue = new Queue(QUEUES.SLACK_ALERTS, { connection, defaultJobOptions });
export const architectureQueue = new Queue(QUEUES.ARCHITECTURE_BUILD, { connection, defaultJobOptions });
export const docGenerationQueue = new Queue(QUEUES.DOC_GENERATION, { connection, defaultJobOptions });
