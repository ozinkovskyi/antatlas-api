// B5.9 — Stuck-syncStage reaper.
//
// When the worker process is SIGKILL'd mid-job, ConfluenceConnection.syncStage
// stays at "ingesting" / "linking" / "computing" until either the user calls
// POST /freshness/refresh (which has its own takeover-after-30min logic) or
// the worker boots and runs this reaper. Without this, the dashboard shows a
// perpetual sync that never resolves.

import type { Prisma, PrismaClient } from "@prisma/client";

export const STUCK_SYNC_AFTER_MS = 30 * 60 * 1000;

const IN_FLIGHT_STAGES = ["ingesting", "linking", "computing"] as const;

export interface ReapStuckSyncsOptions {
  stuckAfterMs?: number;
}

export interface ReapStuckSyncsResult {
  reaped: number;
}

/**
 * Mark every ConfluenceConnection whose sync has been in-flight longer than
 * `stuckAfterMs` as `done` with an explanatory error. Atomic via a single
 * `updateMany` whose where-guard ensures only stuck rows are touched —
 * concurrent calls are safe (the second sees count=0 for already-claimed rows).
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
