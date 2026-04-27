// Human review actions for doc-code matches.
// Only `needs_review` matches can be approved/rejected/deferred/edited.
// Every action is atomic (status-guarded updateMany) and append-only logged.
//
// Idempotency contract: a second call against the same match for the same
// terminal status is a no-op that returns the existing match. A call that
// would change status against a non-`needs_review` match throws ConflictError.

import type { PrismaClient, Prisma, DocCodeMatch, MatchStatus } from "@prisma/client";
import { ConflictError, NotFoundError } from "../errors.js";

type Tx = Prisma.TransactionClient;

export interface ReviewActorInput {
  matchId: string;
  orgId: string;
  userId: string;
  reason?: string;
}

export interface EditMatchInput extends ReviewActorInput {
  repoId?: string | null;
  specId?: string | null;
  serviceId?: string | null;
  reason: string;
}

export async function approveMatch(
  prisma: PrismaClient,
  input: ReviewActorInput,
): Promise<DocCodeMatch> {
  return prisma.$transaction((tx) =>
    transitionReview(tx, input, "confirmed", "accepted"),
  );
}

export async function rejectMatch(
  prisma: PrismaClient,
  input: ReviewActorInput & { reason: string },
): Promise<DocCodeMatch> {
  return prisma.$transaction((tx) =>
    transitionReview(tx, input, "rejected", "rejected"),
  );
}

export async function deferMatch(
  prisma: PrismaClient,
  input: ReviewActorInput,
): Promise<DocCodeMatch> {
  return prisma.$transaction((tx) =>
    transitionReview(tx, input, "deferred", "deferred"),
  );
}

export async function editMatch(
  prisma: PrismaClient,
  input: EditMatchInput,
): Promise<DocCodeMatch> {
  const { matchId, orgId, userId, reason, repoId, specId, serviceId } = input;
  return prisma.$transaction(async (tx) => {
    const existing = await loadAndAuthorize(tx, matchId, orgId);
    requireNeedsReview(existing.status);

    const decidedAt = new Date();
    await tx.docCodeMatch.update({
      where: { id: matchId },
      data: {
        repoId: repoId ?? existing.repoId,
        specId: specId ?? existing.specId,
        serviceId: serviceId ?? existing.serviceId,
        status: "confirmed",
        decidedBy: "human",
        decidedByUserId: userId,
        decidedAt,
      },
    });

    await tx.matchDecisionLog.create({
      data: {
        orgId,
        matchId,
        docSourceId: existing.docSourceId,
        repoId: repoId ?? existing.repoId,
        specId: specId ?? existing.specId,
        previousStatus: existing.status,
        newStatus: "confirmed",
        score: existing.score,
        signalsSnapshot: [],
        decision: "edited",
        decidedBy: "human",
        decidedByUserId: userId,
        reason,
        decidedAt,
      },
    });

    const updated = await tx.docCodeMatch.findUnique({ where: { id: matchId } });
    if (!updated) throw new NotFoundError("Match disappeared mid-transaction");
    return updated;
  });
}

async function transitionReview(
  tx: Tx,
  input: ReviewActorInput,
  newStatus: MatchStatus,
  decision: "accepted" | "rejected" | "deferred",
): Promise<DocCodeMatch> {
  const { matchId, orgId, userId, reason } = input;
  const existing = await loadAndAuthorize(tx, matchId, orgId);

  if (existing.status === newStatus && existing.decidedBy === "human") {
    return existing;
  }
  requireNeedsReview(existing.status);

  const decidedAt = new Date();
  const result = await tx.docCodeMatch.updateMany({
    where: { id: matchId, orgId, status: "needs_review" },
    data: {
      status: newStatus,
      decidedBy: "human",
      decidedByUserId: userId,
      decidedAt,
    },
  });

  if (result.count === 0) {
    throw new ConflictError(
      "Match is no longer eligible for review (concurrent modification)",
    );
  }

  await tx.matchDecisionLog.create({
    data: {
      orgId,
      matchId,
      docSourceId: existing.docSourceId,
      repoId: existing.repoId,
      specId: existing.specId,
      previousStatus: existing.status,
      newStatus,
      score: existing.score,
      signalsSnapshot: [],
      decision,
      decidedBy: "human",
      decidedByUserId: userId,
      reason,
      decidedAt,
    },
  });

  const updated = await tx.docCodeMatch.findUnique({ where: { id: matchId } });
  if (!updated) throw new NotFoundError("Match disappeared mid-transaction");
  return updated;
}

async function loadAndAuthorize(
  tx: Tx,
  matchId: string,
  orgId: string,
): Promise<DocCodeMatch> {
  const match = await tx.docCodeMatch.findUnique({ where: { id: matchId } });
  if (!match || match.orgId !== orgId) {
    throw new NotFoundError("Match not found");
  }
  return match;
}

function requireNeedsReview(status: MatchStatus): void {
  if (status !== "needs_review") {
    throw new ConflictError(
      `Only needs_review matches can be reviewed (current status: ${status})`,
    );
  }
}
