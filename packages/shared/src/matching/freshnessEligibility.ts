// Trust gate for freshness consumers.
// Only matches with status `auto_linked` (system-confidence) or `confirmed`
// (human-approved) participate in freshness/architecture/health computations.
// Rejected, deferred, needs_review, and unmapped matches are excluded.

import type { MatchStatus, Prisma } from "@prisma/client";

export const FRESHNESS_ELIGIBLE_STATUSES: ReadonlyArray<MatchStatus> = [
  "auto_linked",
  "confirmed",
];

export const freshnessEligibleStatusFilter: Prisma.DocCodeMatchWhereInput = {
  status: { in: [...FRESHNESS_ELIGIBLE_STATUSES] },
};

export function isFreshnessEligible(status: MatchStatus): boolean {
  return FRESHNESS_ELIGIBLE_STATUSES.includes(status);
}
