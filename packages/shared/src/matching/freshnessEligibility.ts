// Trust gate for INTERNAL freshness consumers (computeFreshness,
// proposals, decideFreshnessFromEvents, repo-badge derivation). Both
// `auto_linked` (engine confidence) and `confirmed` (human approval)
// pass — the engine's high-confidence guess is enough to drive
// downstream computation that gets re-evaluated when the reviewer acts.
//
// **Display-time** is stricter: see DISPLAY_TRUSTED_STATUSES below. The
// freshness page, summary count, and coverage-gaps "covered" filter
// require `confirmed` so the user only sees data they've explicitly
// ratified — this matches the queueBuckets.ts philosophy ("auto_linked
// still needs human Confirm before it counts as truly trusted").

import type { MatchStatus, Prisma } from "@prisma/client";

export const FRESHNESS_ELIGIBLE_STATUSES: ReadonlyArray<MatchStatus> = [
  "auto_linked",
  "confirmed",
];

// Stricter gate for what gets shown to the user. Only confirmed
// matches surface on freshness display + count toward "covered" in
// coverage-gaps. auto_linked still feeds internal freshness compute
// (so a Confirm doesn't need a worker re-run to populate scores) but
// is hidden from the read paths until the human ratifies.
export const DISPLAY_TRUSTED_STATUSES: ReadonlyArray<MatchStatus> = [
  "confirmed",
];

export const displayTrustedStatusFilter: Prisma.DocCodeMatchWhereInput = {
  status: { in: [...DISPLAY_TRUSTED_STATUSES] },
};

export const freshnessEligibleStatusFilter: Prisma.DocCodeMatchWhereInput = {
  status: { in: [...FRESHNESS_ELIGIBLE_STATUSES] },
};

export function isFreshnessEligible(status: MatchStatus): boolean {
  return FRESHNESS_ELIGIBLE_STATUSES.includes(status);
}

export function isDisplayTrusted(status: MatchStatus): boolean {
  return DISPLAY_TRUSTED_STATUSES.includes(status);
}
