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
    requireEditable(existing.status);

    // The route always sends all three target fields, using `null` to clear
    // the non-target sides on a kind switch (e.g. repo→spec). `??` would treat
    // those nulls as "preserve existing" and keep both sides — collapsing the
    // single-target invariant. Use `!== undefined` so explicit nulls clear and
    // omitted fields preserve.
    const nextRepoId = repoId !== undefined ? repoId : existing.repoId;
    const nextSpecId = specId !== undefined ? specId : existing.specId;
    const nextServiceId = serviceId !== undefined ? serviceId : existing.serviceId;

    await assertTargetsBelongToOrg(tx, orgId, {
      repoId: nextRepoId,
      specId: nextSpecId,
      serviceId: nextServiceId,
    });

    const decidedAt = new Date();
    await tx.docCodeMatch.update({
      where: { id: matchId },
      data: {
        repoId: nextRepoId,
        specId: nextSpecId,
        serviceId: nextServiceId,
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
        repoId: nextRepoId,
        specId: nextSpecId,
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

    // Cascade: when the target actually shifted, any open DocUpdateProposal for
    // this match was computed against the old target's commits/summary. Leaving
    // it open misleads the reviewer — its evidence no longer describes the new
    // target. Dismiss so the next computeFreshness run can open a fresh, correct
    // proposal. Reason-only edits (same target ids) skip the cascade.
    const targetChanged =
      nextRepoId !== existing.repoId ||
      nextSpecId !== existing.specId ||
      nextServiceId !== existing.serviceId;
    if (targetChanged) {
      await tx.docUpdateProposal.updateMany({
        where: { matchId, status: "open" },
        data: {
          status: "dismissed",
          dismissedReason: "match_retargeted",
        },
      });
    }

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
  requireReviewable(existing.status);

  const decidedAt = new Date();
  // Compare-and-swap on the exact status we read. Widening the gate to allow
  // auto_linked (B4.1/B4.3) means we can no longer hardcode "needs_review"
  // here — the updateMany would silently update 0 rows and throw the wrong
  // ConflictError. Using existing.status keeps the concurrent-modification
  // guard intact across both reviewable statuses.
  const result = await tx.docCodeMatch.updateMany({
    where: { id: matchId, orgId, status: existing.status },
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

  // Cascade: when a match is rejected or deferred, any open DocUpdateProposal
  // for it is no longer actionable — the underlying link the reviewer was being
  // asked to act on has been disowned. Auto-dismiss so the review queue does
  // not surface orphan proposals against a non-trusted match.
  if (newStatus === "rejected" || newStatus === "deferred") {
    await tx.docUpdateProposal.updateMany({
      where: { matchId, status: "open" },
      data: {
        status: "dismissed",
        dismissedReason: `match_${newStatus}`,
      },
    });
  }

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

// Cross-org guard for editMatch: storing a foreign target ID would let the
// evidence panel resolve to another org's repo/spec/service via Prisma include
// (which joins by id, not by orgId). Reject before the write lands.
async function assertTargetsBelongToOrg(
  tx: Tx,
  orgId: string,
  targets: { repoId: string | null; specId: string | null; serviceId: string | null },
): Promise<void> {
  if (targets.repoId) {
    const repo = await tx.repository.findUnique({
      where: { id: targets.repoId },
      select: { orgId: true },
    });
    if (!repo || repo.orgId !== orgId) {
      throw new NotFoundError("Target repo not found in this organization");
    }
  }
  if (targets.specId) {
    const spec = await tx.spec.findUnique({
      where: { id: targets.specId },
      select: { orgId: true },
    });
    if (!spec || spec.orgId !== orgId) {
      throw new NotFoundError("Target spec not found in this organization");
    }
  }
  if (targets.serviceId) {
    const service = await tx.serviceNode.findUnique({
      where: { id: targets.serviceId },
      select: { orgId: true },
    });
    if (!service || service.orgId !== orgId) {
      throw new NotFoundError("Target service not found in this organization");
    }
  }
}

// All review actions (approve, reject, defer, edit) accept the same status set.
// auto_linked is system-decided but not human-locked, so a human can override
// it directly — corrects a high-confidence-but-wrong match without the
// reject-then-relink dance. Human-terminal statuses (confirmed/rejected/
// deferred) stay locked; the existing decision must be undone first.
const REVIEWABLE_STATUSES: ReadonlyArray<MatchStatus> = ["needs_review", "auto_linked"];

function requireReviewable(status: MatchStatus): void {
  if (!REVIEWABLE_STATUSES.includes(status)) {
    throw new ConflictError(
      `Only needs_review or auto_linked matches can be reviewed (current status: ${status})`,
    );
  }
}

const requireEditable = requireReviewable;
