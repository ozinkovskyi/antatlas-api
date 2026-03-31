import { FRESHNESS, type FreshnessScore } from "../constants.js";

/**
 * Computes the staleness gap in days between code change and doc update.
 */
export function computeStaleDays(
  codeLastChangedAt: Date,
  docLastUpdatedAt: Date,
): number {
  if (codeLastChangedAt <= docLastUpdatedAt) return 0;
  const diffMs = codeLastChangedAt.getTime() - docLastUpdatedAt.getTime();
  return Math.floor(diffMs / (1000 * 60 * 60 * 24));
}

/**
 * Converts a stale day count to a freshness score label.
 */
export function scoreFromStaleDays(staleDays: number): FreshnessScore {
  if (staleDays <= FRESHNESS.FRESH_MAX_DAYS) return "fresh";
  if (staleDays <= FRESHNESS.DRIFTING_MAX_DAYS) return "drifting";
  if (staleDays <= FRESHNESS.STALE_MAX_DAYS) return "stale";
  return "dead";
}

/**
 * Returns true if the new score is worse than the previous score.
 */
export function isScoreDowngrade(
  previous: FreshnessScore,
  next: FreshnessScore,
): boolean {
  const order: FreshnessScore[] = ["fresh", "drifting", "stale", "dead"];
  return order.indexOf(next) > order.indexOf(previous);
}
