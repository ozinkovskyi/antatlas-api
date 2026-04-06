import { Worker } from "bullmq";
import pino from "pino";
import { QUEUES } from "@antatlas/shared";
import { connection } from "./queues.js";
import { setupScheduler } from "./scheduler.js";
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

// GitHub ingestion handles both INGEST_REPOS and EXTRACT_DEPENDENCIES jobs
new Worker(
  QUEUES.GITHUB_INGESTION,
  async (job) => {
    if (job.name === "ingest-repos" || job.name === "nightly-full-sync") {
      return processGitHubIngestion(job);
    }
    if (job.name === "extract-dependencies") {
      return processExtractDependencies(job);
    }
  },
  { connection, concurrency: 1 },
);

new Worker(QUEUES.CONFLUENCE_INGESTION, processConfluenceIngestion, { connection, concurrency: 2 });
new Worker(QUEUES.FRESHNESS_COMPUTATION, processFreshness, { connection, concurrency: 3 });
new Worker(QUEUES.WEBHOOK_PROCESSING, processWebhook, { connection, concurrency: 5 });
new Worker(QUEUES.LLM_ANALYSIS, processLLMAnalysis, { connection, concurrency: 3 });
new Worker(QUEUES.SLACK_ALERTS, processSlackAlert, { connection, concurrency: 5 });
new Worker(QUEUES.ARCHITECTURE_BUILD, processArchitectureBuild, { connection, concurrency: 1 });
new Worker(QUEUES.DOC_GENERATION, processDocGeneration, { connection, concurrency: 1 });

// Start scheduled jobs (nightly sync)
await setupScheduler(connection);

logger.info("Worker started. Listening for jobs on all queues...");
