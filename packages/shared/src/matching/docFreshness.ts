// Doc freshness — decoupled from matching.
//
// Freshness asks: "is this doc still aligned with the underlying code/spec?"
// It is NOT the same question as matching ("is this doc about that code?").
//
// Trust gate: only `auto_linked` (system-confidence) and `confirmed` (human-approved)
// matches drive a real freshness state. Every other status is `unknown`:
//   - rejected/deferred → never compute freshness (caller should skip persistence)
//   - needs_review/unmapped → emit `unknown` so consumers surface the gap explicitly
//
// Drift model:
//   - lastRelevantChange = max(lastRelevantRepoChangeAt, lastRelevantSpecChangeAt)
//   - if no relevant change OR change ≤ doc update      → fresh
//   - else daysBehind = (lastRelevantChange − lastDocUpdateAt) in days
//       0..DRIFTING_MAX_DAYS  → drifting
//       > DRIFTING_MAX_DAYS   → stale
//
// Spec-driven drift is just as authoritative as repo-driven drift; either
// can flip a doc to drifting/stale without the other moving.

import type { MatchStatus } from "@prisma/client";

export type FreshnessStateValue = "fresh" | "drifting" | "stale" | "unknown";

export interface ComputeFreshnessInput {
  matchStatus: MatchStatus | null;
  lastDocUpdateAt: Date | null;
  lastRelevantRepoChangeAt: Date | null;
  lastRelevantSpecChangeAt: Date | null;
  driftingMaxDays?: number;
}

export interface ComputedFreshness {
  state: FreshnessStateValue;
  reason: string;
  lastRelevantRepoChangeAt: Date | null;
  lastRelevantSpecChangeAt: Date | null;
  lastDocUpdateAt: Date | null;
  daysBehind: number;
  shouldPersist: boolean;
}

const DRIFTING_MAX_DAYS = 30;
const TRUSTED_STATUSES: ReadonlyArray<MatchStatus> = ["auto_linked", "confirmed"];
const NO_PERSIST_STATUSES: ReadonlyArray<MatchStatus> = ["rejected", "deferred"];

export function computeDocFreshness(input: ComputeFreshnessInput): ComputedFreshness {
  const {
    matchStatus,
    lastDocUpdateAt,
    lastRelevantRepoChangeAt,
    lastRelevantSpecChangeAt,
    driftingMaxDays = DRIFTING_MAX_DAYS,
  } = input;

  if (matchStatus !== null && NO_PERSIST_STATUSES.includes(matchStatus)) {
    return baseUnknown(input, `Match status '${matchStatus}' — freshness not tracked`, false);
  }

  if (matchStatus === null || !TRUSTED_STATUSES.includes(matchStatus)) {
    return baseUnknown(input, `Match status '${matchStatus ?? "none"}' is not trusted for freshness`, true);
  }

  if (lastDocUpdateAt === null) {
    return baseUnknown(input, "Doc has no lastUpdatedAt timestamp", true);
  }

  const lastRelevantChange = latestOf(lastRelevantRepoChangeAt, lastRelevantSpecChangeAt);
  if (lastRelevantChange === null) {
    return {
      ...timestamps(input),
      state: "fresh",
      reason: "No relevant repo or spec changes recorded",
      daysBehind: 0,
      shouldPersist: true,
    };
  }

  if (lastRelevantChange.getTime() <= lastDocUpdateAt.getTime()) {
    return {
      ...timestamps(input),
      state: "fresh",
      reason: "Doc was updated at or after the last relevant code/spec change",
      daysBehind: 0,
      shouldPersist: true,
    };
  }

  const daysBehind = daysBetween(lastRelevantChange, lastDocUpdateAt);
  if (daysBehind <= driftingMaxDays) {
    return {
      ...timestamps(input),
      state: "drifting",
      reason: driftReason(daysBehind, lastRelevantRepoChangeAt, lastRelevantSpecChangeAt),
      daysBehind,
      shouldPersist: true,
    };
  }

  return {
    ...timestamps(input),
    state: "stale",
    reason: driftReason(daysBehind, lastRelevantRepoChangeAt, lastRelevantSpecChangeAt),
    daysBehind,
    shouldPersist: true,
  };
}

function baseUnknown(input: ComputeFreshnessInput, reason: string, shouldPersist: boolean): ComputedFreshness {
  return {
    ...timestamps(input),
    state: "unknown",
    reason,
    daysBehind: 0,
    shouldPersist,
  };
}

function timestamps(input: ComputeFreshnessInput) {
  return {
    lastRelevantRepoChangeAt: input.lastRelevantRepoChangeAt,
    lastRelevantSpecChangeAt: input.lastRelevantSpecChangeAt,
    lastDocUpdateAt: input.lastDocUpdateAt,
  };
}

function latestOf(a: Date | null, b: Date | null): Date | null {
  if (a === null) return b;
  if (b === null) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

function daysBetween(later: Date, earlier: Date): number {
  return Math.floor((later.getTime() - earlier.getTime()) / (1000 * 60 * 60 * 24));
}

function driftReason(days: number, repoAt: Date | null, specAt: Date | null): string {
  const drivers: string[] = [];
  if (repoAt) drivers.push("repo");
  if (specAt) drivers.push("spec");
  const driver = drivers.length > 0 ? drivers.join("+") : "unknown source";
  return `Doc is ${days} day(s) behind ${driver} change`;
}
