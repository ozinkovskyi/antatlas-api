import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { JOBS, enqueue } from "@antatlas/shared";
import { githubQueue } from "../queues.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("pollAllReposForChanges");

// Local-dev safety net: enqueue one INGEST_REPOS per connected repo so the
// existing ingest chain handles "find new commits since lastSyncedAt" the
// same way the dashboard's "Sync now" button does. Idempotent against
// webhook delivery — repo_change_events is uniquely keyed on commitSha,
// so a tick that races a webhook results in alreadyPresent=N, inserted=0.
export async function pollAllReposForChanges(_job: Job): Promise<void> {
  const logger = sharedLogger("pollAllReposForChanges", _job);
  const repos = await prisma.repository.findMany({
    where: { org: { githubConnection: { isNot: null } } },
    select: {
      id: true,
      orgId: true,
      fullName: true,
      org: { select: { githubConnection: { select: { installationId: true } } } },
    },
  });

  let enqueued = 0;
  for (const repo of repos) {
    const installationId = repo.org.githubConnection?.installationId;
    if (!installationId) continue;

    // Duplicate guard mirrors routes/repos.ts:172 — skip repos already syncing
    // so the polling tick doesn't pile parallel ingests on a slow worker.
    const existing = await prisma.syncJob.findFirst({
      where: { orgId: repo.orgId, repoId: repo.id, status: "active" },
      select: { id: true },
    });
    if (existing) continue;

    const syncJob = await prisma.syncJob.create({
      data: { orgId: repo.orgId, scope: "repo", repoId: repo.id },
    });
    // Cron-triggered (no parent request, no parent job carrying a trace).
    // Pass parentRequestId: null explicitly so the absence is intentional,
    // not an oversight the linter might miss later. No `opts.jobId` —
    // BullMQ dedup against past completed runs was structurally broken
    // (24h `removeOnComplete.age` is not a TTL but a retention cap
    // applied AT enqueue, so the dedup hits before cleanup). Serialization
    // for "user-click + cron tick race" is handled at the worker by
    // runWithOrgLock("github"); auto-uuid here lets both attempts queue,
    // first holds the lock, second waits and runs after. Fixed 2026-06-08.
    await enqueue(
      githubQueue,
      JOBS.INGEST_REPOS,
      {
        orgId: repo.orgId,
        installationId: Number(installationId),
        repoIds: [repo.id],
        syncJobId: syncJob.id,
      },
      { parentRequestId: null },
    );
    enqueued += 1;
  }

  logger.info(
    { repoCount: repos.length, enqueued, skipped: repos.length - enqueued },
    "Polling tick complete",
  );
}
