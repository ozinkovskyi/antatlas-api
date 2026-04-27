// T7 — DocUpdateProposal producer.
//
// Called from computeFreshness AFTER persistDocFreshness, when a *trusted*
// match transitions into a drift state (drifting | stale). We surface the
// drift to humans without mutating the source doc — pilot scope is read-only.
//
// Idempotency: at most one row in {open} status per matchId. A repeated flip
// while a proposal is already open is a no-op (returns the existing row).
// Once the proposal is dismissed/applied, a future flip can open a new one.

import { Prisma } from "@prisma/client";
import type { PrismaClient, DocUpdateProposal, FreshnessState } from "@prisma/client";

export type DriftState = Extract<FreshnessState, "drifting" | "stale">;

export function isDriftState(state: FreshnessState): state is DriftState {
  return state === "drifting" || state === "stale";
}

export interface ProposalCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
  repoName: string;
}

export interface MaybeCreateProposalInput {
  orgId: string;
  matchId: string;
  docSourceId: string;
  previousState: FreshnessState | null;
  newState: FreshnessState;
  changeSummary?: string | null;
  relatedCommits?: ProposalCommit[];
}

export interface MaybeCreateProposalResult {
  created: DocUpdateProposal | null;
  reason: "no_drift" | "no_transition" | "already_open" | "created";
  existing?: DocUpdateProposal;
}

/**
 * Create a DocUpdateProposal when a *trusted* match drifts. Rules:
 *   1. newState must be drifting or stale (else: no_drift).
 *   2. If an open proposal exists for this match: no-op (already_open) —
 *      reviewers haven't acted on the previous one yet, don't pile on.
 *   3. If the LATEST closed proposal triggered at the same drift level
 *      we're seeing now: no-op (no_transition) — they already saw and
 *      dismissed this exact state, re-surfacing would be noise.
 *   4. Otherwise (no history, or latest closed was a different drift level —
 *      e.g. dismissed at "drifting", state has now escalated to "stale"):
 *      open a fresh proposal. The `previousState` field is informational only.
 *
 * Caller is responsible for upstream trust gating — by the time we get here,
 * the match status must already be auto_linked or confirmed (computeFreshness
 * enforces this before persisting freshness in the first place).
 */
export async function maybeCreateProposal(
  prisma: PrismaClient | Prisma.TransactionClient,
  input: MaybeCreateProposalInput,
): Promise<MaybeCreateProposalResult> {
  const { newState } = input;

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
  if (latest && latest.triggeringState === newState) {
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
      relatedCommits: input.relatedCommits && input.relatedCommits.length > 0
        ? (input.relatedCommits as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull,
    },
  });

  return { created, reason: "created" };
}
