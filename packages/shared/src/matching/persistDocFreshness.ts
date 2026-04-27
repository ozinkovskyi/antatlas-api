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

  if (!computed.shouldPersist) {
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
