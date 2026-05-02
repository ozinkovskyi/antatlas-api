// Single writer for DocFreshnessState. All freshness writes flow through here.
// Anyone writing freshness without going through this helper bypasses the trust
// gate in `computeDocFreshness` (legacy date input) or
// `decideFreshnessFromEvents` (P1.4a event input) and should be considered a bug.

import type { Prisma, PrismaClient, DocFreshnessState } from "@prisma/client";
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
