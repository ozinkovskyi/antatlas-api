import { Worker, type Job, type Queue } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { JOBS, QUEUES, reapStuckSyncs, reapStuckSyncJobs, reapStuckProposals, runReaperLoop } from "@antatlas/shared";
import { baseLogger } from "./lib/logger.js";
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
import { config } from "./config.js";
import {
  runWithOrgLock as runWithOrgLockBase,
  DOC_PIPELINE_SCOPE,
  PROPOSAL_PIPELINE_SCOPE,
} from "./runWithOrgLock.js";
import { redis as singletonRedis } from "./orgLock.js";
import {
  assertSoleWorker,
  releaseSoleWorker,
} from "./workerSingletonGuard.js";
import { processGitHubIngestion } from "./jobs/ingestRepos.js";
import { processExtractDependencies } from "./jobs/extractDependencies.js";
import { process as processConfluenceIngestion } from "./jobs/ingestConfluence.js";
import { process as processLLMAnalysis } from "./jobs/linkDocsToCode.js";
import { process as processFreshness } from "./jobs/computeFreshness.js";
import { processProposalDraft } from "./jobs/generateDocUpdateDraft.runner.js";
import { processWriteProposalDraft } from "./jobs/writeProposalDraftToConfluence.runner.js";
import { process as processWebhook } from "./jobs/processWebhook.js";
import { processPushEvent } from "./jobs/processPushEvent.js";
import { processConfluencePageEvent } from "./jobs/processConfluencePageEvent.js";
import { classifyChange } from "./jobs/classifyChange.js";
import { extractSpecDiff } from "./jobs/extractSpecDiff.js";
import { extractDocInRepoDiff } from "./jobs/extractDocInRepoDiff.js";
import { processReapRetention } from "./jobs/reapRetentionJob.js";
import { pollAllReposForChanges } from "./jobs/pollAllReposForChanges.js";
import { process as processArchitectureBuild } from "./jobs/buildArchitecture.js";
import { process as processSlackAlert } from "./jobs/sendSlackAlert.js";
import { process as processDocGeneration } from "./jobs/generateDocs.js";

const logger = baseLogger("worker");

// Persistent worker-lifetime Prisma client. Used for the lock-drop
// visibility callback below; startup reapers still construct their own
// short-lived client because they disconnect after use.
const prisma = new PrismaClient();

// Lookup so re-enqueue can find the right Queue for the current job.
const queueByName: Record<string, Queue> = {
  [QUEUES.GITHUB_INGESTION]: githubQueue,
  [QUEUES.CONFLUENCE_INGESTION]: confluenceQueue,
  [QUEUES.FRESHNESS_COMPUTATION]: freshnessQueue,
  [QUEUES.LLM_ANALYSIS]: llmQueue,
  [QUEUES.ARCHITECTURE_BUILD]: architectureQueue,
  [QUEUES.DOC_GENERATION]: docGenerationQueue,
};

// Scopes that write through to the Confluence connection's sync state.
// Only these scopes get the silent-drop visibility callback — others
// (github-ingest, architecture, doc-generation) have no `confluence_connections`
// row to update and will need their own visibility surfaces later.
const CONFLUENCE_VISIBILITY_SCOPES = new Set<string>([
  DOC_PIPELINE_SCOPE,
  PROPOSAL_PIPELINE_SCOPE,
]);

function runWithOrgLock<T>(
  scope: string,
  job: Job<{ orgId?: string; _lockBusyRetries?: number }>,
  handler: () => Promise<T>,
): Promise<T | undefined> {
  const onDropped = CONFLUENCE_VISIBILITY_SCOPES.has(scope) && job.data?.orgId
    ? async (reason: string) => {
        // `updateMany` so a deleted-mid-flight connection no-ops instead
        // of throwing P2025. The visibility write is best-effort — the
        // outer try/catch in runWithOrgLock swallows any error.
        await prisma.confluenceConnection.updateMany({
          where: { orgId: job.data.orgId! },
          data: {
            syncStage: "dropped",
            syncDroppedAt: new Date(),
            syncDroppedReason: reason,
            syncFinishedAt: new Date(),
            syncError: null,
          },
        });
      }
    : undefined;
  return runWithOrgLockBase({ scope, job, queueByName, onDropped }, handler);
}

// Boot-edge singleton guard — refuse-to-start if ANOTHER worker is
// running on a DIFFERENT gitSha. Prevents the orphan round-robin
// failure mode where stale `pnpm dev:worker` watch processes share
// queues with a fresh boot. Must run BEFORE `new Worker(...)` calls
// below so a refused process never registers with BullMQ. See
// `docs/backlog/dev-worker-singleton-guard.md` for the full story.
await assertSoleWorker(singletonRedis, logger);

// B5.9 / P3.B.4: reap any sync left in-flight by a previous worker that was
// killed mid-job. Two reapers run here, in this order:
//   - reapStuckSyncs:    ConfluenceConnection.syncStage (30-min threshold)
//   - reapStuckSyncJobs: SyncJob.status='active'         (60-min threshold)
// Failures must NOT prevent worker boot — log and proceed; the route-level
// reapers still kick in eventually.
{
  const startupPrisma = new PrismaClient();
  try {
    const cf = await reapStuckSyncs(startupPrisma);
    if (cf.reaped > 0) {
      logger.warn({ reaped: cf.reaped }, "Reaped stuck Confluence syncs at startup");
    }
    const sj = await reapStuckSyncJobs(startupPrisma);
    if (sj.reaped > 0) {
      logger.warn({ reaped: sj.reaped }, "Reaped stuck SyncJob rows at startup");
    }
    // F3 (B4): DocUpdateProposal rows stranded in `applying` (worker
    // crashed between status flip and Confluence PUT). Reset to `open`
    // with applyError set so the UI shows Retry rather than a spinner.
    const props = await reapStuckProposals(startupPrisma);
    if (props.reaped > 0) {
      logger.warn({ reaped: props.reaped }, "Reaped stuck DocUpdateProposal rows at startup");
    }
  } catch (err) {
    logger.error({ err }, "Startup stuck-sync reaper failed — continuing boot");
  } finally {
    await startupPrisma.$disconnect().catch(() => {});
  }
}

// Periodic reaper: sweeps every 60s with a 5min staleness threshold so
// a zombie chain auto-clears within ~6 min instead of requiring a
// worker restart. Survives via setInterval (process-scoped — no BullMQ
// scheduler debris). The startup sweep above handles the boot-time
// catch-up; this loop handles the steady state.
const reaperPrisma = new PrismaClient();
runReaperLoop(reaperPrisma, {
  onSweep: (r) => logger.warn(r, "Periodic reaper swept stuck state"),
  onError: (err) => logger.error({ err }, "Periodic reaper iteration failed"),
});

// GitHub ingestion handles INGEST_REPOS, EXTRACT_DEPENDENCIES, and
// EXTRACT_SPEC_DIFF (P1.3b). All require GitHub API access; concurrency is
// kept at 1 to stay within rate-limit budgets.
new Worker(
  QUEUES.GITHUB_INGESTION,
  async (job: Job<{ orgId?: string }>) => {
    if (job.name === "ingest-repos" || job.name === "nightly-full-sync") {
      return runWithOrgLock("github-ingest", job, () => processGitHubIngestion(job as Job<never>));
    }
    if (job.name === "extract-dependencies") {
      return runWithOrgLock("github-extract", job, () => processExtractDependencies(job as Job<never>));
    }
    if (job.name === JOBS.EXTRACT_SPEC_DIFF) {
      return runWithOrgLock("github-spec-diff", job, () => extractSpecDiff(job as Job<never>));
    }
    if (job.name === JOBS.EXTRACT_DOC_IN_REPO_DIFF) {
      return runWithOrgLock("github-doc-diff", job, () => extractDocInRepoDiff(job as Job<never>));
    }
    if (job.name === JOBS.REAP_RETENTION) {
      // P2.7 — retention reaper: cross-org, no per-org lock (sweeps all
      // orgs internally). Runs nightly at 03:00 UTC via the scheduler.
      return processReapRetention(job);
    }
    if (job.name === JOBS.POLL_ALL_REPOS_FOR_CHANGES) {
      // Local-dev webhook fallback. Cross-org coordinator — no per-org lock.
      // Each enqueued INGEST_REPOS will take its own org-ingest lock.
      return pollAllReposForChanges(job);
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
// Webhook queue dispatches by job.name — currently PR-merge and push events.
new Worker(
  QUEUES.WEBHOOK_PROCESSING,
  async (job: Job<{ orgId?: string }>) => {
    if (job.name === JOBS.PROCESS_PR_WEBHOOK) {
      return processWebhook(job as Job<never>);
    }
    if (job.name === JOBS.PROCESS_PUSH_EVENT) {
      return processPushEvent(job as Job<never>);
    }
    if (job.name === JOBS.PROCESS_CONFLUENCE_PAGE_EVENT) {
      return processConfluencePageEvent(job as Job<never>);
    }
    if (job.name === JOBS.CLASSIFY_CHANGE) {
      return classifyChange(job as Job<never>);
    }
    logger.warn({ jobName: job.name, jobId: job.id }, "Unknown webhook job — ignoring");
    return undefined;
  },
  { connection, concurrency: 5 },
);
// LLM_ANALYSIS queue handles three job types under TWO different scopes:
//   • LINK_DOCS_TO_CODE — match docs to code (F1/F2). Runs under
//     DOC_PIPELINE_SCOPE alongside ingest + compute so the refresh
//     chain is end-to-end serialized.
//   • GENERATE_DOC_UPDATE_DRAFT (F3 B1) and
//     WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE (F3 F1) — run under
//     PROPOSAL_PIPELINE_SCOPE so a 3-8min Claude-bound drafter can't
//     block the refresh chain (ingest/link/compute, ~30-60s).
//     Writeback shares the drafter's scope so a stale proposal can't
//     race its own writeback (drafter could supersede).
// Dispatch by job.name. The scope split was P0 fix on 2026-05-14 after
// a refresh job got dropped by the lock-busy-exhaust path during an
// 8-minute drafter run.
new Worker(
  QUEUES.LLM_ANALYSIS,
  async (job: Job<{ orgId?: string }>) => {
    if (job.name === JOBS.GENERATE_DOC_UPDATE_DRAFT) {
      return runWithOrgLock(PROPOSAL_PIPELINE_SCOPE, job, () => processProposalDraft(job as Job<never>));
    }
    if (job.name === JOBS.WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE) {
      return runWithOrgLock(PROPOSAL_PIPELINE_SCOPE, job, () => processWriteProposalDraft(job as Job<never>));
    }
    return runWithOrgLock(DOC_PIPELINE_SCOPE, job, () => processLLMAnalysis(job as Job<never>));
  },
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

// S3.4 — publish this process's identity (pid + git sha + started-at)
// so the API's /health/worker endpoint can surface deploy state on the
// dashboard. Best-effort: a redis hiccup here shouldn't prevent the
// worker from accepting jobs.
try {
  const { startWorkerHealthHeartbeat } = await import("./workerHealth.js");
  const record = await startWorkerHealthHeartbeat();
  logger.info({ ...record }, "Worker health published — heartbeat started");
} catch (err) {
  logger.error({ err }, "Worker health publish failed — continuing boot");
}

// Deploy-skew watchdog. Off by default; opt-in via env flag. When the
// API's gitSha and ours diverge for longer than tolerance, we exit so
// the orchestrator restarts us at the current image and skew clears.
let stopSkewWatchdog: (() => void) | null = null;
if (config.ENABLE_DEPLOY_SKEW_WATCHDOG) {
  try {
    const { startSkewWatchdog } = await import("./skewWatchdog.js");
    stopSkewWatchdog = startSkewWatchdog({
      apiUrl: config.API_HEALTH_URL,
      toleranceMs: config.SKEW_TOLERANCE_SECONDS * 1000,
      intervalMs: config.SKEW_CHECK_INTERVAL_SECONDS * 1000,
    });
    logger.info(
      {
        toleranceSeconds: config.SKEW_TOLERANCE_SECONDS,
        intervalSeconds: config.SKEW_CHECK_INTERVAL_SECONDS,
      },
      "Deploy-skew watchdog started",
    );
  } catch (err) {
    logger.error({ err }, "Failed to start deploy-skew watchdog — continuing boot");
  }
}

logger.info("Worker started. Listening for jobs on all queues...");

// S3.3 — graceful shutdown. Without this, SIGTERM (from `service.sh
// stop`/`restart`) leaves orgLock keys in redis holding the org's
// ingest chain for the full TTL window. The 2-min default TTL is the
// SIGKILL floor; SIGTERM hook brings it to ~0. Idempotent: a second
// signal is no-op because shuttingDown short-circuits.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  // Stop the skew watchdog FIRST so it doesn't race with the rest of
  // shutdown by trying to process.exit(1) mid-cleanup.
  if (stopSkewWatchdog) {
    try {
      stopSkewWatchdog();
    } catch (err) {
      logger.error({ err, signal }, "Worker shutdown — stopSkewWatchdog failed");
    }
  }
  try {
    const { releaseAllHeldLocks, heldLocksCount } = await import("./orgLock.js");
    const heldBefore = heldLocksCount();
    const released = await releaseAllHeldLocks();
    logger.info({ signal, heldBefore, released }, "Worker shutdown — released org locks");
  } catch (err) {
    logger.error({ err, signal }, "Worker shutdown — releaseAllHeldLocks failed");
  }
  // Singleton guard — clear our per-pid key so the next boot doesn't
  // see a stale registration during the 90s TTL window. Independent
  // try/catch: a failure here must not abort process exit.
  try {
    await releaseSoleWorker(singletonRedis);
  } catch (err) {
    logger.error({ err, signal }, "Worker shutdown — releaseSoleWorker failed");
  }
  // S3.4 — clear the health key so the API surfaces "Worker offline".
  // Independent try/catch: a failure to clear must not abort exit.
  try {
    const { stopWorkerHealthHeartbeat } = await import("./workerHealth.js");
    await stopWorkerHealthHeartbeat();
  } catch (err) {
    logger.error({ err, signal }, "Worker shutdown — stopWorkerHealthHeartbeat failed");
  }
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
