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
};

export const githubQueue = new Queue(QUEUES.GITHUB_INGESTION, { connection, defaultJobOptions });
export const confluenceQueue = new Queue(QUEUES.CONFLUENCE_INGESTION, { connection, defaultJobOptions });
export const freshnessQueue = new Queue(QUEUES.FRESHNESS_COMPUTATION, { connection, defaultJobOptions });
export const webhookQueue = new Queue(QUEUES.WEBHOOK_PROCESSING, { connection, defaultJobOptions });
export const llmQueue = new Queue(QUEUES.LLM_ANALYSIS, { connection, defaultJobOptions });
export const slackQueue = new Queue(QUEUES.SLACK_ALERTS, { connection, defaultJobOptions });
export const architectureQueue = new Queue(QUEUES.ARCHITECTURE_BUILD, { connection, defaultJobOptions });
export const docGenerationQueue = new Queue(QUEUES.DOC_GENERATION, { connection, defaultJobOptions });
