// Single writer for DocFreshnessState. All freshness writes flow through here.
// Anyone writing freshness without going through this helper bypasses the trust
// gate in `computeDocFreshness` (legacy date input) or
// `decideFreshnessFromEvents` (P1.4a event input) and should be considered a bug.
//
// S2.1 — persistDocFreshnessFromDecision additionally writes a
// DocFreshnessStateTransition row whenever the state changes. Read of the
// previous state, the upsert, and the transition write all run inside the
// same $transaction so a partial failure can't leave the audit log out of
// sync with the live state (e.g. transition row claiming we went stale
// while the live row still says fresh).

import type { Prisma, PrismaClient, DocFreshnessState, FreshnessState } from "@prisma/client";
import { computeDocFreshness, type ComputeFreshnessInput } from "./docFreshness.js";
import type { DecideFreshnessResult } from "./decideFreshnessFromEvents.js";

export interface PersistDocFreshnessInput extends ComputeFreshnessInput {
  orgId: string;
  docSourceId: string;
  matchId: string | null;
  // P1.4a — optional evidence pointers from the new event-driven decision.
  // Legacy date-input callers omit these and persist [] (the schema default).
  evidenceEventIds?: string[];
  evidenceSignalIds?: string[];
}

export async function persistDocFreshness(
  prisma: PrismaClient | Prisma.TransactionClient,
  input: PersistDocFreshnessInput,
): Promise<DocFreshnessState | null> {
  const { orgId, docSourceId, matchId, evidenceEventIds, evidenceSignalIds } = input;
  const computed = computeDocFreshness(input);

  // B5.3: shouldPersist=false fires only for actively-untrusted statuses
  // (rejected/deferred). A prior trusted compute may have written a
  // drifting/stale row; without this delete it survives forever and the
  // dashboard keeps surfacing drift for a match the reviewer disowned.
  // For other untrusted-but-keepable cases (needs_review/unmapped) the
  // helper returns shouldPersist=true with state="unknown" — those rows
  // are kept on purpose so consumers can show "link exists, trust unknown".
  if (!computed.shouldPersist) {
    await prisma.docFreshnessState.deleteMany({
      where: { orgId, docSourceId },
    });
    return null;
  }

  const data = {
    orgId,
    docSourceId,
    matchId,
    state: computed.state,
    reason: computed.reason,
    lastRelevantRepoChangeAt: computed.lastRelevantRepoChangeAt,
    lastRelevantSpecChangeAt: computed.lastRelevantSpecChangeAt,
    lastDocUpdateAt: computed.lastDocUpdateAt,
    evidenceEventIds: evidenceEventIds ?? [],
    evidenceSignalIds: evidenceSignalIds ?? [],
    computedAt: new Date(),
  };

  return prisma.docFreshnessState.upsert({
    where: { orgId_docSourceId: { orgId, docSourceId } },
    create: data,
    update: {
      matchId,
      state: data.state,
      reason: data.reason,
      lastRelevantRepoChangeAt: data.lastRelevantRepoChangeAt,
      lastRelevantSpecChangeAt: data.lastRelevantSpecChangeAt,
      lastDocUpdateAt: data.lastDocUpdateAt,
      evidenceEventIds: data.evidenceEventIds,
      evidenceSignalIds: data.evidenceSignalIds,
      computedAt: data.computedAt,
    },
  });
}

// P1.4a — write a DocFreshnessState row from a precomputed decision (event-
// driven path). Use this when computeFreshness has already resolved the state
// via decideFreshnessFromEvents — passing `evidence: yes` carries the
// pointer arrays into the row, so the UI can render the "why is this stale"
// bullet list later (P1.4d).
export interface PersistDocFreshnessFromDecisionInput {
  orgId: string;
  docSourceId: string;
  matchId: string | null;
  decision: DecideFreshnessResult;
}

export async function persistDocFreshnessFromDecision(
  prisma: PrismaClient | Prisma.TransactionClient,
  input: PersistDocFreshnessFromDecisionInput,
): Promise<DocFreshnessState | null> {
  const { orgId, docSourceId, matchId, decision } = input;

  if (!decision.shouldPersist) {
    await prisma.docFreshnessState.deleteMany({
      where: { orgId, docSourceId },
    });
    return null;
  }

  const data = {
    orgId,
    docSourceId,
    matchId,
    state: decision.state,
    reason: decision.reason,
    lastRelevantRepoChangeAt: decision.lastRelevantRepoChangeAt,
    lastRelevantSpecChangeAt: decision.lastRelevantSpecChangeAt,
    lastDocUpdateAt: decision.lastDocUpdateAt,
    evidenceEventIds: decision.evidenceEventIds,
    evidenceSignalIds: decision.evidenceSignalIds,
    computedAt: new Date(),
  };

  const work = async (
    tx: PrismaClient | Prisma.TransactionClient,
  ): Promise<DocFreshnessState> => {
    // Read previous state inside the same transaction as the upsert so the
    // transition decision sees a consistent view (no other writer can sneak
    // a state change between this read and the upsert below).
    const previous = await tx.docFreshnessState.findUnique({
      where: { orgId_docSourceId: { orgId, docSourceId } },
      select: { state: true },
    });

    const upserted = await tx.docFreshnessState.upsert({
      where: { orgId_docSourceId: { orgId, docSourceId } },
      create: data,
      update: {
        matchId,
        state: data.state,
        reason: data.reason,
        lastRelevantRepoChangeAt: data.lastRelevantRepoChangeAt,
        lastRelevantSpecChangeAt: data.lastRelevantSpecChangeAt,
        lastDocUpdateAt: data.lastDocUpdateAt,
        evidenceEventIds: data.evidenceEventIds,
        evidenceSignalIds: data.evidenceSignalIds,
        computedAt: data.computedAt,
      },
    });

    // S2.1 — record the transition only when the state actually changed.
    // First-ever write (previous=null) is always a transition (fromState=null).
    // Idempotent re-runs with the same state write no transition row.
    const previousState: FreshnessState | null = previous?.state ?? null;
    if (previousState !== upserted.state) {
      await tx.docFreshnessStateTransition.create({
        data: {
          orgId,
          docSourceId,
          fromState: previousState,
          toState: upserted.state,
          // The top-weight evidence is by convention the first element of
          // each list (decideFreshnessFromEvents sorts by relevance). Both
          // arrays may be empty for a "no upstream signal" transition,
          // which is legitimate — e.g. a doc edit that flips state to fresh.
          triggerEventId: decision.evidenceEventIds[0] ?? null,
          triggerSignalId: decision.evidenceSignalIds[0] ?? null,
        },
      });
    }

    return upserted;
  };

  // Reuse the caller's transaction client when one was passed; otherwise wrap
  // our three operations (find/upsert/optional create) in a fresh $transaction
  // so any one failure rolls back all of them.
  if ("$transaction" in prisma && typeof prisma.$transaction === "function") {
    return (prisma as PrismaClient).$transaction(work);
  }
  return work(prisma);
}
