// B5.9 / P3.B.4 — Stuck-sync reapers.
//
// Two related kinds of "stuck":
//
//   1. ConfluenceConnection.syncStage in {ingesting, linking, computing}
//      → covered by reapStuckSyncs (B5.9). 30-min threshold matches the
//        per-org atomic claim window used by /freshness/refresh.
//
//   2. SyncJob.status='active' for the GitHub ingestion path → covered by
//      reapStuckSyncJobs (P3.B.4). 60-min threshold: a push-driven sync
//      typically completes in < 5 minutes; an active row > 1h old means
//      a worker crashed mid-job and BullMQ won't deliver the retry to a
//      different worker because we don't track ownership at the row level.
//      The dashboard polls sync_jobs and hangs on a stuck row until a
//      user clicks "Re-sync" (which has its own takeover) or this reaper
//      flips it.
//
// Both helpers are atomic via a single `updateMany` whose where-guard
// ensures only stuck rows are touched — concurrent calls are safe.

import type { Prisma, PrismaClient } from "@prisma/client";

export const STUCK_SYNC_AFTER_MS = 30 * 60 * 1000;
export const STUCK_SYNC_JOB_AFTER_MS = 60 * 60 * 1000;

const IN_FLIGHT_STAGES = ["ingesting", "linking", "computing"] as const;

export interface ReapStuckSyncsOptions {
  stuckAfterMs?: number;
}

export interface ReapStuckSyncsResult {
  reaped: number;
}

/**
 * Mark every ConfluenceConnection whose sync has been in-flight longer than
 * `stuckAfterMs` as `done` with an explanatory error.
 *
 * Intended call sites:
 *   - Worker process startup (recovery from SIGKILL between cycles).
 *   - A periodic cron, if/when one is added.
 *
 * NOT to be confused with the per-org atomic claim in /freshness/refresh —
 * that route flips a stuck row to "ingesting" because the user is starting a
 * NEW sync. This helper marks rows as terminated because no sync is running.
 */
export async function reapStuckSyncs(
  prisma: PrismaClient | Prisma.TransactionClient,
  options: ReapStuckSyncsOptions = {},
): Promise<ReapStuckSyncsResult> {
  const stuckAfterMs = options.stuckAfterMs ?? STUCK_SYNC_AFTER_MS;
  const stuckBefore = new Date(Date.now() - stuckAfterMs);
  const result = await prisma.confluenceConnection.updateMany({
    where: {
      syncStage: { in: [...IN_FLIGHT_STAGES] },
      syncStartedAt: { lt: stuckBefore },
    },
    data: {
      syncStage: "done",
      syncFinishedAt: new Date(),
      syncError: "Worker restart — sync abandoned mid-flight",
    },
  });
  return { reaped: result.count };
}

export interface ReapStuckSyncJobsOptions {
  stuckAfterMs?: number;
}

export interface ReapStuckSyncJobsResult {
  reaped: number;
}

/**
 * P3.B.4 — Mark every SyncJob with status='active' whose startedAt is older
 * than `stuckAfterMs` as 'failed' with reason 'worker_restart'. The dashboard
 * stops showing a hanging spinner; subsequent re-sync clicks are unblocked.
 */
export async function reapStuckSyncJobs(
  prisma: PrismaClient | Prisma.TransactionClient,
  options: ReapStuckSyncJobsOptions = {},
): Promise<ReapStuckSyncJobsResult> {
  const stuckAfterMs = options.stuckAfterMs ?? STUCK_SYNC_JOB_AFTER_MS;
  const stuckBefore = new Date(Date.now() - stuckAfterMs);
  const result = await prisma.syncJob.updateMany({
    where: {
      status: "active",
      startedAt: { lt: stuckBefore },
    },
    data: {
      status: "failed",
      completedAt: new Date(),
      error: "Worker restart — sync abandoned mid-flight",
    },
  });
  return { reaped: result.count };
}
