import { Worker, type Job } from "bullmq";
import pino from "pino";
import { QUEUES } from "@antatlas/shared";
import { connection } from "./queues.js";
import { setupScheduler } from "./scheduler.js";
import { withOrgLock } from "./orgLock.js";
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

// Per-org single-flight: serialize the (ingest → link → compute → architecture → docgen) chain
// so two concurrent jobs for the same orgId can't interleave writes. If the lock isn't acquired,
// we skip cleanly — the in-flight run will produce the current snapshot, and the duplicate is
// already deduped at the API layer (POST /freshness/refresh atomic claim).
async function runWithOrgLock<T>(
  scope: string,
  orgId: string | undefined,
  jobId: string | undefined,
  handler: () => Promise<T>,
): Promise<T | undefined> {
  if (!orgId) return handler();

  const result = await withOrgLock(orgId, scope, handler);
  if (!result.acquired) {
    logger.warn({ orgId, scope, jobId }, "Skipping job — another run is in flight for this org");
    return undefined;
  }
  return result.value;
}

// GitHub ingestion handles both INGEST_REPOS and EXTRACT_DEPENDENCIES jobs
new Worker(
  QUEUES.GITHUB_INGESTION,
  async (job: Job<{ orgId?: string }>) => {
    if (job.name === "ingest-repos" || job.name === "nightly-full-sync") {
      return runWithOrgLock("github-ingest", job.data?.orgId, job.id, () => processGitHubIngestion(job as Job<never>));
    }
    if (job.name === "extract-dependencies") {
      return runWithOrgLock("github-extract", job.data?.orgId, job.id, () => processExtractDependencies(job as Job<never>));
    }
  },
  { connection, concurrency: 1 },
);

new Worker(
  QUEUES.CONFLUENCE_INGESTION,
  (job: Job<{ orgId?: string }>) =>
    runWithOrgLock("confluence-ingest", job.data?.orgId, job.id, () => processConfluenceIngestion(job as Job<never>)),
  { connection, concurrency: 2 },
);
new Worker(
  QUEUES.FRESHNESS_COMPUTATION,
  (job: Job<{ orgId?: string }>) =>
    runWithOrgLock("compute-freshness", job.data?.orgId, job.id, () => processFreshness(job as Job<never>)),
  { connection, concurrency: 3 },
);
new Worker(QUEUES.WEBHOOK_PROCESSING, processWebhook, { connection, concurrency: 5 });
new Worker(
  QUEUES.LLM_ANALYSIS,
  (job: Job<{ orgId?: string }>) =>
    runWithOrgLock("link-docs", job.data?.orgId, job.id, () => processLLMAnalysis(job as Job<never>)),
  { connection, concurrency: 3 },
);
new Worker(QUEUES.SLACK_ALERTS, processSlackAlert, { connection, concurrency: 5 });
new Worker(
  QUEUES.ARCHITECTURE_BUILD,
  (job: Job<{ orgId?: string }>) =>
    runWithOrgLock("architecture", job.data?.orgId, job.id, () => processArchitectureBuild(job as Job<never>)),
  { connection, concurrency: 1 },
);
new Worker(
  QUEUES.DOC_GENERATION,
  (job: Job<{ orgId?: string }>) =>
    runWithOrgLock("doc-generation", job.data?.orgId, job.id, () => processDocGeneration(job as Job<never>)),
  { connection, concurrency: 1 },
);

// Start scheduled jobs (nightly sync)
await setupScheduler(connection);

logger.info("Worker started. Listening for jobs on all queues...");
