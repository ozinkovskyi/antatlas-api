// P1.4a — event-driven freshness decision (4-filter chain).
//
// This is the new home for the freshness decision when called from
// computeFreshness with the event log + spec signals as inputs. It implements
// the chain documented in memory project_freshness_decision_logic.md:
//
//   Filter 1 (trust): match.status ∈ {auto_linked, confirmed} else unknown
//   Filter 2 (relevance): event must carry weight ≥ RELEVANCE_THRESHOLD
//                         to count toward drift (caller is responsible for
//                         filtering before calling — we accept whatever you
//                         pass and trust it has been filtered)
//   Filter 3 (semantic): any breaking SpecChangeSignal → stale immediately
//   Filter 4 (temporal): days(latestEvent − docUpdate) ≤ DRIFTING_MAX_DAYS
//                        → drifting; else → stale
//
// The legacy `computeDocFreshness` (date-input version) is preserved for
// backward compatibility. New callers should prefer this function so they
// get evidence pointers for free.

import type { MatchStatus } from "@prisma/client";
import { isFreshnessEligible } from "./freshnessEligibility.js";
import type { FreshnessStateValue } from "./docFreshness.js";

const DRIFTING_MAX_DAYS = 30;
const NO_PERSIST_STATUSES: ReadonlyArray<MatchStatus> = ["rejected", "deferred"];

export interface RelevantEventInput {
  eventId: string;
  authoredAt: Date;
  /** caller has already confirmed weight >= RELEVANCE_THRESHOLD */
  weight: number;
}

export interface BreakingSpecSignalInput {
  signalId: string;
  eventId: string;
  authoredAt: Date;
  changeType: string;
  pointer: string;
}

export interface DecideFreshnessInput {
  matchStatus: MatchStatus | null;
  hasTarget: boolean;                      // match has a non-null repoId or specId
  lastDocUpdateAt: Date | null;
  relevantEvents: RelevantEventInput[];    // already weight-filtered + post-doc-update
  breakingSpecSignals: BreakingSpecSignalInput[]; // already post-doc-update
  driftingMaxDays?: number;
  // P2.9 — when true, code-only changes never demote the doc. A doc flagged
  // evergreen is always "fresh" UNLESS a breaking spec change is observed
  // (a removed endpoint genuinely breaks the doc and the override defers).
  evergreen?: boolean;
}

export interface DecideFreshnessResult {
  state: FreshnessStateValue;
  reason: string;
  daysBehind: number;
  lastRelevantRepoChangeAt: Date | null;
  lastRelevantSpecChangeAt: Date | null;
  lastDocUpdateAt: Date | null;
  evidenceEventIds: string[];
  evidenceSignalIds: string[];
  shouldPersist: boolean;
}

export function decideFreshnessFromEvents(
  input: DecideFreshnessInput,
): DecideFreshnessResult {
  const {
    matchStatus,
    hasTarget,
    lastDocUpdateAt,
    relevantEvents,
    breakingSpecSignals,
    driftingMaxDays = DRIFTING_MAX_DAYS,
    evergreen = false,
  } = input;

  const lastRelevantRepoChangeAt = latestEventDate(relevantEvents);
  const lastRelevantSpecChangeAt = latestSignalDate(breakingSpecSignals);

  // ── Filter 1: trust gate ──────────────────────────────────────────────
  if (matchStatus !== null && NO_PERSIST_STATUSES.includes(matchStatus)) {
    return {
      ...emptyTimestamps(),
      state: "unknown",
      reason: `Match status '${matchStatus}' — freshness not tracked`,
      daysBehind: 0,
      evidenceEventIds: [],
      evidenceSignalIds: [],
      shouldPersist: false,                // delete legacy state
    };
  }

  if (matchStatus === null || !isFreshnessEligible(matchStatus) || !hasTarget) {
    return {
      ...emptyTimestamps(),
      lastDocUpdateAt,
      state: "unknown",
      reason: `Match status '${matchStatus ?? "none"}' is not trusted for freshness`,
      daysBehind: 0,
      evidenceEventIds: [],
      evidenceSignalIds: [],
      shouldPersist: true,                  // persist unknown so UI shows the gap
    };
  }

  if (lastDocUpdateAt === null) {
    return {
      ...emptyTimestamps(),
      state: "unknown",
      reason: "Doc has no lastUpdatedAt timestamp",
      daysBehind: 0,
      evidenceEventIds: [],
      evidenceSignalIds: [],
      shouldPersist: true,
    };
  }

  // ── Filter 3: any breaking spec change → stale immediately ────────────
  if (breakingSpecSignals.length > 0) {
    const summary = breakingSpecChangesReason(breakingSpecSignals);
    return {
      lastRelevantRepoChangeAt,
      lastRelevantSpecChangeAt,
      lastDocUpdateAt,
      state: "stale",
      reason: summary,
      daysBehind: lastRelevantSpecChangeAt
        ? daysBetween(lastRelevantSpecChangeAt, lastDocUpdateAt)
        : 0,
      // Evidence: every breaking signal + every relevant event we know about.
      // The UI distinguishes by source via the id namespace.
      evidenceSignalIds: breakingSpecSignals.map((s) => s.signalId),
      evidenceEventIds: relevantEvents.map((e) => e.eventId),
      shouldPersist: true,
    };
  }

  // ── P2.9 — evergreen short-circuit ────────────────────────────────────
  // Doc is flagged evergreen and there's no breaking spec change. Code-side
  // events are ignored regardless of count or recency. The reason text
  // names the override so reviewers understand why it didn't go drifting.
  if (evergreen) {
    return {
      lastRelevantRepoChangeAt,
      lastRelevantSpecChangeAt,
      lastDocUpdateAt,
      state: "fresh",
      reason: "Doc is marked evergreen — code changes do not affect freshness",
      daysBehind: 0,
      evidenceEventIds: [],
      evidenceSignalIds: [],
      shouldPersist: true,
    };
  }

  // ── Filter 2 already done by caller; if nothing relevant, fresh ───────
  if (relevantEvents.length === 0) {
    return {
      ...emptyTimestamps(),
      lastDocUpdateAt,
      state: "fresh",
      reason: "No relevant repo or spec changes since doc update",
      daysBehind: 0,
      evidenceEventIds: [],
      evidenceSignalIds: [],
      shouldPersist: true,
    };
  }

  // ── Filter 4: temporal split ──────────────────────────────────────────
  const latestRelevant = lastRelevantRepoChangeAt!;     // safe — relevantEvents is non-empty
  if (latestRelevant.getTime() <= lastDocUpdateAt.getTime()) {
    return {
      lastRelevantRepoChangeAt,
      lastRelevantSpecChangeAt,
      lastDocUpdateAt,
      state: "fresh",
      reason: "Doc was updated at or after the last relevant code change",
      daysBehind: 0,
      evidenceEventIds: [],
      evidenceSignalIds: [],
      shouldPersist: true,
    };
  }

  const daysBehind = daysBetween(latestRelevant, lastDocUpdateAt);
  if (daysBehind <= driftingMaxDays) {
    return {
      lastRelevantRepoChangeAt,
      lastRelevantSpecChangeAt,
      lastDocUpdateAt,
      state: "drifting",
      reason: `Doc is ${daysBehind} day(s) behind ${relevantEvents.length} relevant change(s)`,
      daysBehind,
      evidenceEventIds: relevantEvents.map((e) => e.eventId),
      evidenceSignalIds: [],
      shouldPersist: true,
    };
  }

  return {
    lastRelevantRepoChangeAt,
    lastRelevantSpecChangeAt,
    lastDocUpdateAt,
    state: "stale",
    reason: `Doc is ${daysBehind} day(s) behind ${relevantEvents.length} relevant change(s)`,
    daysBehind,
    evidenceEventIds: relevantEvents.map((e) => e.eventId),
    evidenceSignalIds: [],
    shouldPersist: true,
  };
}

function latestEventDate(events: RelevantEventInput[]): Date | null {
  let max: Date | null = null;
  for (const e of events) {
    if (max === null || e.authoredAt.getTime() > max.getTime()) max = e.authoredAt;
  }
  return max;
}

function latestSignalDate(signals: BreakingSpecSignalInput[]): Date | null {
  let max: Date | null = null;
  for (const s of signals) {
    if (max === null || s.authoredAt.getTime() > max.getTime()) max = s.authoredAt;
  }
  return max;
}

function daysBetween(later: Date, earlier: Date): number {
  return Math.floor((later.getTime() - earlier.getTime()) / (1000 * 60 * 60 * 24));
}

function emptyTimestamps() {
  return {
    lastRelevantRepoChangeAt: null,
    lastRelevantSpecChangeAt: null,
    lastDocUpdateAt: null,
  };
}

function breakingSpecChangesReason(signals: BreakingSpecSignalInput[]): string {
  if (signals.length === 1) {
    const s = signals[0]!;
    return `Breaking spec change: ${s.changeType} at ${s.pointer}`;
  }
  return `${signals.length} breaking spec change(s); first: ${signals[0]!.changeType} at ${signals[0]!.pointer}`;
}
