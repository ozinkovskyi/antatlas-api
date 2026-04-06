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
