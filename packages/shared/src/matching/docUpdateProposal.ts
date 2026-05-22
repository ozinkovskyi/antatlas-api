// T7 — DocUpdateProposal producer.
//
// Called from computeFreshness AFTER persistDocFreshness, when a *trusted*
// match transitions into a drift state (drifting | stale). We surface the
// drift to humans without mutating the source doc — pilot scope is read-only.
//
// Idempotency: at most one row in {open} status per matchId. A repeated flip
// while a proposal is already open is a no-op (returns the existing row).
// Once the proposal is dismissed/applied, a future flip can open a new one.

import type { PrismaClient, DocUpdateProposal, FreshnessState, Prisma } from "@prisma/client";
import { isFreshnessEligible } from "./freshnessEligibility.js";

export type DriftState = Extract<FreshnessState, "drifting" | "stale">;

export function isDriftState(state: FreshnessState): state is DriftState {
  return state === "drifting" || state === "stale";
}

export interface MaybeCreateProposalInput {
  orgId: string;
  matchId: string;
  docSourceId: string;
  previousState: FreshnessState | null;
  newState: FreshnessState;
  changeSummary?: string | null;
  // S1.2 — pointer array into RepoChangeEvent.id. The proposal stores
  // pointers, not a snapshot — UI joins these to surface commit metadata.
  // Reuses `DocFreshnessState.evidenceEventIds` populated immediately before
  // the proposal write, so both surfaces reference the same event set.
  relatedEventIds?: string[];
}

export interface MaybeCreateProposalResult {
  created: DocUpdateProposal | null;
  reason:
    | "no_drift"
    | "no_transition"
    | "already_open"
    | "created"
    | "untrusted"
    | "auto_closed";
  existing?: DocUpdateProposal;
  /** Count of open proposals auto-closed by a fresh-state transition (P1.4b). */
  autoClosedCount?: number;
}

// P1.4b — sentinel `dismissedReason` written when a proposal is auto-closed
// by computeFreshness because the doc returned to fresh. Distinguishes from
// human-driven dismissals so future UI can render "resolved by upstream
// activity" vs. "dismissed by reviewer".
export const AUTO_CLOSE_REASON = "auto: doc returned to fresh state";

/**
 * Create a DocUpdateProposal when a *trusted* match drifts. Rules:
 *   1. The underlying DocCodeMatch must be in a freshness-eligible status
 *      (auto_linked | confirmed). If not, return `untrusted`. This is a
 *      defence-in-depth check — computeFreshness already gates the call,
 *      but a future caller (or a race where the match was rejected after
 *      freshness was computed but before this function ran) must not
 *      surface drift on a non-trusted link.
 *   2. newState must be drifting or stale (else: no_drift).
 *   3. If an open proposal exists for this match: no-op (already_open) —
 *      reviewers haven't acted on the previous one yet, don't pile on.
 *   4. If the LATEST closed proposal triggered at the same drift level
 *      we're seeing now: no-op (no_transition) — they already saw and
 *      dismissed this exact state, re-surfacing would be noise.
 *   5. Otherwise (no history, or latest closed was a different drift level —
 *      e.g. dismissed at "drifting", state has now escalated to "stale"):
 *      open a fresh proposal. The `previousState` field is informational only.
 */
export async function maybeCreateProposal(
  prisma: PrismaClient | Prisma.TransactionClient,
  input: MaybeCreateProposalInput,
): Promise<MaybeCreateProposalResult> {
  const { newState } = input;

  // Trust gate: load the current match status and short-circuit if not
  // eligible. Done first so a race-rejected match never gets a proposal,
  // even if the computeFreshness caller already passed its own gate.
  const match = await prisma.docCodeMatch.findUnique({
    where: { id: input.matchId },
    select: { status: true },
  });
  if (!match || !isFreshnessEligible(match.status)) {
    return { created: null, reason: "untrusted" };
  }

  // P1.4b — when the doc returns to fresh, auto-close any open proposals
  // for this match. Reviewers shouldn't see a stale "this drifted" surface
  // after upstream activity has resolved the drift; we mark the rows
  // dismissed with a sentinel reason so future UI can distinguish auto-
  // close from human dismissal.
  if (newState === "fresh") {
    const updated = await prisma.docUpdateProposal.updateMany({
      where: { matchId: input.matchId, status: "open" },
      data: { status: "dismissed", dismissedReason: AUTO_CLOSE_REASON },
    });
    return { created: null, reason: "auto_closed", autoClosedCount: updated.count };
  }

  if (!isDriftState(newState)) {
    return { created: null, reason: "no_drift" };
  }

  const latest = await prisma.docUpdateProposal.findFirst({
    where: { matchId: input.matchId },
    orderBy: { createdAt: "desc" },
  });
  if (latest && latest.status === "open") {
    return { created: null, reason: "already_open", existing: latest };
  }
  // Suppress duplicates ONLY when the latest closure was a real human
  // dismissal at the same drift level. The doc demonstrably did NOT
  // advance, so re-surfacing would be noise. For:
  //   - `applied`        → doc was written via write-back; new drift is genuinely new
  //   - `superseded`     → replaced by a newer proposal; new drift is genuinely new
  //   - dismissed with `AUTO_CLOSE_REASON` (P1.4b) → auto-closed because the
  //     doc returned to fresh; subsequent drift is a fresh event
  // … we must create a new proposal.
  const isHumanDismissedAtSameState =
    !!latest &&
    latest.status === "dismissed" &&
    latest.dismissedReason !== AUTO_CLOSE_REASON &&
    latest.triggeringState === newState;
  if (isHumanDismissedAtSameState) {
    return { created: null, reason: "no_transition" };
  }

  const created = await prisma.docUpdateProposal.create({
    data: {
      orgId: input.orgId,
      matchId: input.matchId,
      docSourceId: input.docSourceId,
      triggeringState: newState,
      status: "open",
      changeSummary: input.changeSummary ?? null,
      // S1.2 — store pointers; empty array means "no event evidence
      // available", which is the normal case for spec-only drift.
      relatedEventIds: input.relatedEventIds ?? [],
    },
  });

  return { created, reason: "created" };
}
