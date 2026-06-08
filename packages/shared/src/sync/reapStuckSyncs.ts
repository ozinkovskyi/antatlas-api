// Stuck-sync reapers — sweep zombie state when the worker chain dies
// without writing terminal status.
//
// Background: "Is a refresh active?" has historically had four
// disagreeing sources of truth — `SyncJob.status`, BullMQ queue state,
// `ConfluenceConnection.syncStage`, and the runWithOrgLock advisory
// lock. Every "Refresh hangs forever" incident was a divergence between
// them. These reapers don't fix the architectural fragmentation (that's
// the Tier-3 schema redesign in backlog/ATL-impact) — they bound the
// blast radius so the UI auto-recovers within minutes instead of
// requiring a manual worker restart.
//
// Two zombies to clear:
//
//   1. ConfluenceConnection.syncStage in {ingesting, linking, computing}
//      whose worker died without flipping to a terminal stage. Also
//      clears `syncCancelRequestedAt` because a cancel signal on a dead
//      chain is meaningless and pins the UI's "Cancelling…" state.
//
//   2. SyncJob.status='active' rows whose worker died after the API
//      created the row but before any progress could be written.
//
// Both helpers are atomic via a single `updateMany` whose where-guard
// ensures only stuck rows are touched — concurrent calls are safe.
//
// Threshold: 5 minutes. Pre-fix this was 30/60min, chosen to be safe
// against legitimate long-running ingests. Reality check: incremental
// chains complete in seconds; full org sync from scratch is < 2 min.
// The 30min window meant a user clicking Refresh after a worker crash
// saw a ghost spinner for half an hour before recovery. 5 min is loose
// enough for the largest legitimate chain we ship today while keeping
// stuck-state UX bounded. Combined with the 60s periodic sweep in
// `runReaperLoop`, worst-case stuck-UI is ~6min.

import type { Prisma, PrismaClient } from "@prisma/client";

export const STUCK_SYNC_AFTER_MS = 5 * 60 * 1000;
export const STUCK_SYNC_JOB_AFTER_MS = 5 * 60 * 1000;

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
      syncStage: "dropped",
      syncFinishedAt: new Date(),
      // Clear cancel signal too — a cancel set on a dead chain pins the
      // UI in "Cancelling…" until the next user-initiated reset, since
      // no worker will ever read the signal and clear it. Without this,
      // resetting syncStage alone leaves `syncCancelRequestedAt != null`
      // and the dashboard's `isCancelling` predicate stays true.
      syncCancelRequestedAt: null,
      syncError: "abandoned mid-flight — reaper swept zombie chain",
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
      error: "abandoned mid-flight — reaper swept zombie row",
    },
  });
  return { reaped: result.count };
}

/**
 * Periodic reaper loop. Worker starts this at boot — sweeps every
 * `intervalMs` so a zombie chain can never sit longer than
 * `stuckAfterMs + intervalMs` before the UI auto-clears.
 *
 * Why setInterval and not a BullMQ scheduler:
 *   - Reaper is a property of the worker process, not the work queue.
 *     If the worker is dead, you don't WANT a queued reaper running on
 *     no-one's behalf.
 *   - No new BullMQ scheduler id to clean up across restarts.
 *   - Tight loop is naturally bounded by the worker's lifetime.
 *
 * Returns a cleanup function the caller invokes during shutdown.
 */
export interface ReaperLoopOptions {
  intervalMs?: number;
  stuckAfterMs?: number;
  onSweep?: (result: { confluenceReaped: number; syncJobReaped: number }) => void;
  onError?: (err: unknown) => void;
}

export function runReaperLoop(
  prisma: PrismaClient,
  options: ReaperLoopOptions = {},
): () => void {
  const intervalMs = options.intervalMs ?? 60_000;
  const stuckAfterMs = options.stuckAfterMs;
  const handle = setInterval(async () => {
    try {
      const cf = await reapStuckSyncs(prisma, { stuckAfterMs });
      const sj = await reapStuckSyncJobs(prisma, { stuckAfterMs });
      if (options.onSweep && (cf.reaped > 0 || sj.reaped > 0)) {
        options.onSweep({ confluenceReaped: cf.reaped, syncJobReaped: sj.reaped });
      }
    } catch (err) {
      if (options.onError) options.onError(err);
    }
  }, intervalMs);
  // Don't block worker exit on a pending timer.
  handle.unref?.();
  return () => clearInterval(handle);
}
