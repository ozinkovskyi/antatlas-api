import { Worker, type Job, type Queue } from "bullmq";
import pino from "pino";
import { QUEUES } from "@antatlas/shared";
import {
  connection,
  confluenceQueue,
  freshnessQueue,
  llmQueue,
  githubQueue,
  architectureQueue,
  docGenerationQueue,
} from "./queues.js";
import { setupScheduler } from "./scheduler.js";
import { runWithOrgLock as runWithOrgLockBase, DOC_PIPELINE_SCOPE } from "./runWithOrgLock.js";
import { processGitHubIngestion } from "./jobs/ingestRepos.js";
import { processExtractDependencies } from "./jobs/extractDependencies.js";
import { process as processConfluenceIngestion } from "./jobs/ingestConfluence.js";
import { process as processLLMAnalysis } from "./jobs/linkDocsToCode.js";
import { process as processFreshness } from "./jobs/computeFreshness.js";
import { process as processWebhook } from "./jobs/processWebhook.js";
import { process as processArchitectureBuild } from "./jobs/buildArchitecture.js";
import { process as processSlackAlert } from "./jobs/sendSlackAlert.js";
import { process as processDocGeneration } from "./jobs/generateDocs.js";

const logger = pino({ name: "worker" });

// Lookup so re-enqueue can find the right Queue for the current job.
const queueByName: Record<string, Queue> = {
  [QUEUES.GITHUB_INGESTION]: githubQueue,
  [QUEUES.CONFLUENCE_INGESTION]: confluenceQueue,
  [QUEUES.FRESHNESS_COMPUTATION]: freshnessQueue,
  [QUEUES.LLM_ANALYSIS]: llmQueue,
  [QUEUES.ARCHITECTURE_BUILD]: architectureQueue,
  [QUEUES.DOC_GENERATION]: docGenerationQueue,
};

function runWithOrgLock<T>(
  scope: string,
  job: Job<{ orgId?: string; _lockBusyRetries?: number }>,
  handler: () => Promise<T>,
): Promise<T | undefined> {
  return runWithOrgLockBase({ scope, job, queueByName }, handler);
}

// GitHub ingestion handles both INGEST_REPOS and EXTRACT_DEPENDENCIES jobs
new Worker(
  QUEUES.GITHUB_INGESTION,
  async (job: Job<{ orgId?: string }>) => {
    if (job.name === "ingest-repos" || job.name === "nightly-full-sync") {
      return runWithOrgLock("github-ingest", job, () => processGitHubIngestion(job as Job<never>));
    }
    if (job.name === "extract-dependencies") {
      return runWithOrgLock("github-extract", job, () => processExtractDependencies(job as Job<never>));
    }
  },
  { connection, concurrency: 1 },
);

new Worker(
  QUEUES.CONFLUENCE_INGESTION,
  (job: Job<{ orgId?: string }>) =>
    runWithOrgLock(DOC_PIPELINE_SCOPE, job, () => processConfluenceIngestion(job as Job<never>)),
  { connection, concurrency: 2 },
);
new Worker(
  QUEUES.FRESHNESS_COMPUTATION,
  (job: Job<{ orgId?: string }>) =>
    runWithOrgLock(DOC_PIPELINE_SCOPE, job, () => processFreshness(job as Job<never>)),
  { connection, concurrency: 3 },
);
new Worker(QUEUES.WEBHOOK_PROCESSING, processWebhook, { connection, concurrency: 5 });
new Worker(
  QUEUES.LLM_ANALYSIS,
  (job: Job<{ orgId?: string }>) =>
    runWithOrgLock(DOC_PIPELINE_SCOPE, job, () => processLLMAnalysis(job as Job<never>)),
  { connection, concurrency: 3 },
);
new Worker(QUEUES.SLACK_ALERTS, processSlackAlert, { connection, concurrency: 5 });
new Worker(
  QUEUES.ARCHITECTURE_BUILD,
  (job: Job<{ orgId?: string }>) =>
    runWithOrgLock("architecture", job, () => processArchitectureBuild(job as Job<never>)),
  { connection, concurrency: 1 },
);
new Worker(
  QUEUES.DOC_GENERATION,
  (job: Job<{ orgId?: string }>) =>
    runWithOrgLock("doc-generation", job, () => processDocGeneration(job as Job<never>)),
  { connection, concurrency: 1 },
);

// Start scheduled jobs (nightly sync)
await setupScheduler(connection);

logger.info("Worker started. Listening for jobs on all queues...");
