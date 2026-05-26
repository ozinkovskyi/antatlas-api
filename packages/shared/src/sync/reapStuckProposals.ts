// F3 (B4) — Stuck-applying proposal reaper.
//
// Companion to reapStuckSyncs (B5.9) — same pattern, different table.
// When a user clicks Approve, the API atomically flips DocUpdateProposal
// status to "applying" and enqueues writeProposalDraftToConfluence (F1).
// If the worker crashes between the flip and the Confluence PUT, the row
// is stranded in `applying` and the UI shows a spinner forever.
//
// This helper finds those stranded rows (applyingAt older than the
// threshold) and resets them to "open" with applyError set to a sentinel
// so the UI can show "Try again" instead of hanging. BullMQ's retry
// policy may have already requeued the job; that's fine — the worker
// re-reads status and no-ops on terminal states (engine-grade idempotency).
//
// Intended call sites: worker process startup + periodic cron.
//
// Trust-model note: this helper NEVER touches terminal states
// (`applied`, `dismissed`, `superseded`). The where-guard makes that
// explicit at the DB level — concurrent calls are safe.

import type { Prisma, PrismaClient } from "@prisma/client";

export const STUCK_APPLYING_PROPOSAL_AFTER_MS = 10 * 60 * 1000;

export interface ReapStuckProposalsOptions {
  stuckAfterMs?: number;
}

export interface ReapStuckProposalsResult {
  reaped: number;
}

/**
 * Reset every `DocUpdateProposal` stuck in `applying` past the threshold
 * back to `open` with `applyError='stuck-applying-reaped'`. Idempotent —
 * already-open rows aren't touched.
 */
export async function reapStuckProposals(
  prisma: PrismaClient | Prisma.TransactionClient,
  options: ReapStuckProposalsOptions = {},
): Promise<ReapStuckProposalsResult> {
  const stuckAfterMs = options.stuckAfterMs ?? STUCK_APPLYING_PROPOSAL_AFTER_MS;
  const stuckBefore = new Date(Date.now() - stuckAfterMs);
  const result = await prisma.docUpdateProposal.updateMany({
    where: {
      status: "applying",
      applyingAt: { lt: stuckBefore },
    },
    data: {
      status: "open",
      applyingAt: null,
      // B3 — clear approver attribution when the proposal rolls back
      // from `applying` to `open`. The original approver clicked but
      // no Confluence write landed; surfacing them as "Approver" would
      // mislead reviewers reading the row later.
      appliedByClerkUserId: null,
      applyError: "stuck-applying-reaped",
    },
  });
  return { reaped: result.count };
}
