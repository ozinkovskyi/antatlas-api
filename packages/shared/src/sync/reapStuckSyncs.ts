// Stuck-sync reapers — sweep zombie state when the worker chain dies
// without writing terminal status.
//
// ATL-058 collapse — the original Confluence-side reaper
// (`reapStuckSyncs`) targeted `ConfluenceConnection.syncStage` /
// `.syncStartedAt` / `.syncCancelRequestedAt`. Those 8 columns were
// dropped in migration 20260608170000_drop_confluence_sync_state per
// ADR-006; `sync_jobs` is now the canonical owner of refresh-chain
// state. The Confluence-side reaper is therefore dead — kept as a
// no-op export so in-flight callers (boot path in worker/index.ts,
// nightly retention sweep in reapRetentionJob.ts) compile unchanged
// during the transition; both call sites will be torn out in a
// follow-up cleanup.
//
// What survives:
//   - `reapStuckSyncJobs` — sweeps `sync_jobs.status='active'` rows
//     whose worker died after the API created the row but before any
//     progress could be written. This is the real reaper now.
//   - `runReaperLoop` — periodic loop, now delegates to
//     `RefreshLifecycle.reconcile()` so the aggregate owns the
//     sweep policy.

import type { Prisma, PrismaClient } from "@prisma/client";
import type { RefreshLifecycle } from "../refresh/RefreshLifecycle.js";

export const STUCK_SYNC_AFTER_MS = 5 * 60 * 1000;
export const STUCK_SYNC_JOB_AFTER_MS = 5 * 60 * 1000;

export interface ReapStuckSyncsOptions {
  stuckAfterMs?: number;
}

export interface ReapStuckSyncsResult {
  reaped: number;
}

/**
 * @deprecated ATL-058 — the 8 `ConfluenceConnection.sync*` columns this
 * function used to sweep were dropped in migration
 * `20260608170000_drop_confluence_sync_state`. The function is preserved
 * as a no-op so existing call sites (boot path in worker/index.ts and
 * the nightly retention job) compile unchanged. Refresh-chain state now
 * lives exclusively in `sync_jobs`; use `reapStuckSyncJobs` or
 * `RefreshLifecycle.reconcile()` instead. Both call sites will be torn
 * out in a follow-up cleanup.
 */
export async function reapStuckSyncs(
  _prisma: PrismaClient | Prisma.TransactionClient,
  _options: ReapStuckSyncsOptions = {},
): Promise<ReapStuckSyncsResult> {
  return { reaped: 0 };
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
 * ATL-058 collapse — the loop now delegates to
 * `RefreshLifecycle.reconcile()` instead of calling the two reapers
 * directly. The aggregate owns the sweep policy so callers can't drift
 * out of sync with future changes (e.g. when a future revision adds a
 * proposal-pipeline reconciler, the loop picks it up for free).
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
  onSweep?: (result: { reaped: number }) => void;
  onError?: (err: unknown) => void;
}

export function runReaperLoop(
  lifecycle: RefreshLifecycle,
  options: ReaperLoopOptions = {},
): () => void {
  const intervalMs = options.intervalMs ?? 60_000;
  const stuckAfterMs = options.stuckAfterMs;
  const handle = setInterval(async () => {
    try {
      const result = await lifecycle.reconcile({ stuckAfterMs });
      if (options.onSweep && result.reaped > 0) {
        options.onSweep(result);
      }
    } catch (err) {
      if (options.onError) options.onError(err);
    }
  }, intervalMs);
  // Don't block worker exit on a pending timer.
  handle.unref?.();
  return () => clearInterval(handle);
}
