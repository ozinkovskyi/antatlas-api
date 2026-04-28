// Single writer for DocFreshnessState. All freshness writes flow through here.
// Anyone writing freshness without going through this helper bypasses the trust
// gate in `computeDocFreshness` and should be considered a bug.

import type { Prisma, PrismaClient, DocFreshnessState } from "@prisma/client";
import { computeDocFreshness, type ComputeFreshnessInput } from "./docFreshness.js";

export interface PersistDocFreshnessInput extends ComputeFreshnessInput {
  orgId: string;
  docSourceId: string;
  matchId: string | null;
}

export async function persistDocFreshness(
  prisma: PrismaClient | Prisma.TransactionClient,
  input: PersistDocFreshnessInput,
): Promise<DocFreshnessState | null> {
  const { orgId, docSourceId, matchId } = input;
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
      computedAt: data.computedAt,
    },
  });
}
