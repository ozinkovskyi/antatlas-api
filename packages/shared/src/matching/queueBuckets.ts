// Canonical "what's awaiting human triage" buckets for the Review Queue UI.
// This is the *queue eligibility* gate — distinct from FRESHNESS_ELIGIBLE_STATUSES,
// which is the *trust* gate that lets a match feed freshness/proposals.
//
// The Freshness page's "Needs review" count and the Review Queue tab totals must
// reconcile against these buckets. queueReconciliation.test.ts is the regression net.

import type { MatchStatus } from "@prisma/client";

// MatchStatus values that surface in the Review Queue. Reviewers can act on each
// of these from the queue UI (approve/confirm/reject/defer/edit/restore).
// `confirmed` is deliberately excluded from action-required — it's the only
// trusted-and-locked status and lives in the Trusted tab as read-only audit.
// `auto_linked` is action-required: it's the engine's guess that still needs
// human ratification (Confirm) before it counts as truly trusted.
export const QUEUE_BUCKETS = {
  // Engine produced a primary target with score in [40, 70) — needs human approve/reject.
  needs_review: "needs_review",
  // Engine produced a high-confidence target (score ≥ 70) but no human has
  // ratified it yet. Confirm/Reject/Defer/Edit available; user verifies.
  auto_linked: "auto_linked",
  // Engine could not pick a target (no signals, score < 40, or LLM-only weak).
  // Reviewer can manually retarget via edit or dismiss via reject/defer.
  unmapped: "unmapped",
  // Reviewer-disowned. Kept in the queue tabs as history; restorable via revive.
  rejected: "rejected",
  deferred: "deferred",
} as const;

export type QueueBucket = keyof typeof QUEUE_BUCKETS;

// Statuses that count as "awaiting human action" — what the Freshness page's
// needs_review badge must equal and what powers the Open tab count. rejected/
// deferred are recoverable history (Archive); confirmed is trusted (Trusted).
export const ACTION_REQUIRED_STATUSES: ReadonlyArray<MatchStatus> = [
  "needs_review",
  "auto_linked",
  "unmapped",
];

// All queue-visible statuses (action-required + history). Used by tab list and
// listing endpoint validation.
export const QUEUE_VISIBLE_STATUSES: ReadonlyArray<MatchStatus> = [
  "needs_review",
  "auto_linked",
  "unmapped",
  "rejected",
  "deferred",
];

export function isActionRequired(status: MatchStatus): boolean {
  return ACTION_REQUIRED_STATUSES.includes(status);
}
