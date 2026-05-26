import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient, type MatchStatus } from "@prisma/client";
import {
  approveMatch,
  rejectMatch,
  deferMatch,
  editMatch,
  reviveMatch,
  unconfirmMatch,
  isFreshnessEligible,
  freshnessEligibleStatusFilter,
  FRESHNESS_ELIGIBLE_STATUSES,
} from "../index.js";
import { ConflictError, NotFoundError } from "../errors.js";

const prisma = new PrismaClient();
const RUN_ID = `review-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId: string;
let otherOrgId: string;
let repoId: string;
let altRepoId: string;
let specId: string;

// Each match needs its own DocSource — (T5) @@unique([orgId, docSourceId]) on
// DocCodeMatch forbids two matches sharing a single doc.
async function makeMatch(status: MatchStatus, opts: { repoId?: string | null } = {}) {
  const ds = await prisma.docSource.create({
    data: {
      orgId,
      provider: "confluence",
      externalId: `ext-${RUN_ID}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title: "Doc",
    },
  });
  return prisma.docCodeMatch.create({
    data: {
      orgId,
      docSourceId: ds.id,
      repoId: opts.repoId === undefined ? repoId : opts.repoId,
      status,
      docType: "service",
      score: 60,
      decidedBy: "system",
    },
  });
}

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: `user-test-` + RUN_ID },
  });
  orgId = org.id;
  const other = await prisma.organization.create({
    data: { name: `other-${RUN_ID}`, createdByClerkUserId: "user-other" },
  });
  otherOrgId = other.id;

  repoId = (
    await prisma.repository.create({
      data: { orgId, githubRepoId: BigInt(Date.now()), name: `r-${RUN_ID}`, fullName: `o/r-${RUN_ID}` },
    })
  ).id;
  altRepoId = (
    await prisma.repository.create({
      data: { orgId, githubRepoId: BigInt(Date.now() + 1), name: `r2-${RUN_ID}`, fullName: `o/r2-${RUN_ID}` },
    })
  ).id;
  specId = (
    await prisma.spec.create({
      data: { orgId, source: "github", externalId: `openapi-${RUN_ID}.yaml`, title: "test spec" },
    })
  ).id;
});

afterAll(async () => {
  if (orgId) await prisma.organization.delete({ where: { id: orgId } });
  if (otherOrgId) await prisma.organization.delete({ where: { id: otherOrgId } });
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.docUpdateProposal.deleteMany({ where: { orgId } });
  await prisma.matchDecisionLog.deleteMany({ where: { orgId } });
  await prisma.docCodeMatch.deleteMany({ where: { orgId } });
  await prisma.docSource.deleteMany({ where: { orgId } });
});

describe("approveMatch", () => {
  it("transitions needs_review → confirmed and records human decidedBy", async () => {
    const m = await makeMatch("needs_review");
    const updated = await approveMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-1",
      reason: "Looks correct",
    });
    expect(updated.status).toBe("confirmed");
    expect(updated.decidedBy).toBe("human");
    expect(updated.decidedByUserId).toBe("user-1");
    expect(updated.decidedAt).toBeInstanceOf(Date);
  });

  it("creates a MatchDecisionLog with decision=accepted", async () => {
    const m = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-1", reason: "ok" });
    const logs = await prisma.matchDecisionLog.findMany({ where: { matchId: m.id } });
    expect(logs).toHaveLength(1);
    expect(logs[0]!.decision).toBe("accepted");
    expect(logs[0]!.previousStatus).toBe("needs_review");
    expect(logs[0]!.newStatus).toBe("confirmed");
    expect(logs[0]!.decidedBy).toBe("human");
    expect(logs[0]!.decidedByUserId).toBe("user-1");
    expect(logs[0]!.reason).toBe("ok");
  });

  it("is idempotent — approving an already-confirmed match returns it without a new log", async () => {
    const m = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-1" });
    const before = await prisma.matchDecisionLog.count({ where: { matchId: m.id } });
    const second = await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-1" });
    const after = await prisma.matchDecisionLog.count({ where: { matchId: m.id } });
    expect(second.status).toBe("confirmed");
    expect(after).toBe(before);
  });

  // B4.1 widened the gate: auto_linked is now reviewable (approve/reject/defer).
  // A human approving auto_linked promotes it to confirmed and locks it from
  // future engine recompute — this is the path used to "lock in" a high-
  // confidence engine guess without altering the target.
  it("promotes an auto_linked match to confirmed (B4.1 — auto_linked is reviewable)", async () => {
    const m = await makeMatch("auto_linked");
    const updated = await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-1" });
    expect(updated.status).toBe("confirmed");
    expect(updated.decidedBy).toBe("human");
  });
});

describe("rejectMatch", () => {
  it("transitions needs_review → rejected", async () => {
    const m = await makeMatch("needs_review");
    const updated = await rejectMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-2",
      reason: "Wrong service",
    });
    expect(updated.status).toBe("rejected");
    expect(updated.decidedBy).toBe("human");
  });

  it("logs decision=rejected with reason preserved", async () => {
    const m = await makeMatch("needs_review");
    await rejectMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-2",
      reason: "Stale doc — points to deprecated service",
    });
    const log = await prisma.matchDecisionLog.findFirstOrThrow({ where: { matchId: m.id } });
    expect(log.decision).toBe("rejected");
    expect(log.reason).toContain("deprecated");
  });

  it("is idempotent — second reject is a no-op", async () => {
    const m = await makeMatch("needs_review");
    await rejectMatch(prisma, { matchId: m.id, orgId, userId: "user-2", reason: "no" });
    const before = await prisma.matchDecisionLog.count({ where: { matchId: m.id } });
    const result = await rejectMatch(prisma, { matchId: m.id, orgId, userId: "user-2", reason: "no" });
    expect(result.status).toBe("rejected");
    const after = await prisma.matchDecisionLog.count({ where: { matchId: m.id } });
    expect(after).toBe(before);
  });
});

describe("deferMatch", () => {
  it("transitions needs_review → deferred and keeps human attribution", async () => {
    const m = await makeMatch("needs_review");
    const updated = await deferMatch(prisma, { matchId: m.id, orgId, userId: "user-3" });
    expect(updated.status).toBe("deferred");
    expect(updated.decidedBy).toBe("human");
    expect(updated.decidedByUserId).toBe("user-3");
  });

  it("logs decision=deferred", async () => {
    const m = await makeMatch("needs_review");
    await deferMatch(prisma, { matchId: m.id, orgId, userId: "user-3", reason: "later" });
    const log = await prisma.matchDecisionLog.findFirstOrThrow({ where: { matchId: m.id } });
    expect(log.decision).toBe("deferred");
    expect(log.newStatus).toBe("deferred");
  });
});

describe("reviveMatch", () => {
  it("transitions deferred → needs_review with human attribution", async () => {
    const m = await makeMatch("needs_review");
    await deferMatch(prisma, { matchId: m.id, orgId, userId: "user-3" });
    const revived = await reviveMatch(prisma, { matchId: m.id, orgId, userId: "user-5" });
    expect(revived.status).toBe("needs_review");
    expect(revived.decidedBy).toBe("human");
    expect(revived.decidedByUserId).toBe("user-5");
  });

  it("logs decision=revived with previousStatus=deferred", async () => {
    const m = await makeMatch("needs_review");
    await deferMatch(prisma, { matchId: m.id, orgId, userId: "user-3" });
    await reviveMatch(prisma, { matchId: m.id, orgId, userId: "user-5", reason: "undo" });
    const log = await prisma.matchDecisionLog.findFirstOrThrow({
      where: { matchId: m.id, decision: "revived" },
    });
    expect(log.previousStatus).toBe("deferred");
    expect(log.newStatus).toBe("needs_review");
    expect(log.decidedBy).toBe("human");
    expect(log.reason).toBe("undo");
  });

  it("rejects revive of a needs_review match", async () => {
    const m = await makeMatch("needs_review");
    await expect(
      reviveMatch(prisma, { matchId: m.id, orgId, userId: "user-5" }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("rejects revive of a confirmed match", async () => {
    const m = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-1" });
    await expect(
      reviveMatch(prisma, { matchId: m.id, orgId, userId: "user-5" }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  // Restore from Archive: rejected joined deferred as a restorable status so
  // reviewers can pull a "I changed my mind" row back into the queue without
  // having to rebuild it from scratch. Previously rejected was a one-way trip.
  it("transitions rejected → needs_review with previousStatus=rejected on the audit log", async () => {
    const m = await makeMatch("needs_review");
    await rejectMatch(prisma, { matchId: m.id, orgId, userId: "user-2", reason: "no" });
    const revived = await reviveMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-5",
      reason: "restored — was wrong to reject",
    });
    expect(revived.status).toBe("needs_review");
    expect(revived.decidedBy).toBe("human");
    expect(revived.decidedByUserId).toBe("user-5");

    const log = await prisma.matchDecisionLog.findFirstOrThrow({
      where: { matchId: m.id, decision: "revived" },
    });
    expect(log.previousStatus).toBe("rejected");
    expect(log.newStatus).toBe("needs_review");
    expect(log.reason).toBe("restored — was wrong to reject");
  });

  it("rejects revive of an auto_linked match", async () => {
    const m = await makeMatch("auto_linked");
    await expect(
      reviveMatch(prisma, { matchId: m.id, orgId, userId: "user-5" }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("enforces org isolation", async () => {
    const m = await makeMatch("needs_review");
    await deferMatch(prisma, { matchId: m.id, orgId, userId: "user-3" });
    await expect(
      reviveMatch(prisma, { matchId: m.id, orgId: otherOrgId, userId: "user-5" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

// Drawer-only "Re-open for review" path: confirmed → needs_review. confirmed
// is otherwise HUMAN_LOCKED, so this is the single deliberate way to revoke an
// approval. Audit log records previousStatus=confirmed (versus deferred /
// rejected for an archive Restore) so the two revive paths are distinguishable.
describe("unconfirmMatch", () => {
  it("transitions confirmed → needs_review with human attribution", async () => {
    const m = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-1" });
    const reopened = await unconfirmMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-7",
      reason: "discovered the doc actually covers a different service",
    });
    expect(reopened.status).toBe("needs_review");
    expect(reopened.decidedBy).toBe("human");
    expect(reopened.decidedByUserId).toBe("user-7");
  });

  it("logs decision=revived with previousStatus=confirmed (disambiguates from archive restore)", async () => {
    const m = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-1" });
    await unconfirmMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-7",
      reason: "wrong target",
    });
    const log = await prisma.matchDecisionLog.findFirstOrThrow({
      where: { matchId: m.id, decision: "revived", previousStatus: "confirmed" },
    });
    expect(log.newStatus).toBe("needs_review");
    expect(log.decidedBy).toBe("human");
    expect(log.reason).toBe("wrong target");
  });

  it("rejects unconfirm of a needs_review match", async () => {
    const m = await makeMatch("needs_review");
    await expect(
      unconfirmMatch(prisma, { matchId: m.id, orgId, userId: "user-7" }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("rejects unconfirm of an auto_linked match", async () => {
    const m = await makeMatch("auto_linked");
    await expect(
      unconfirmMatch(prisma, { matchId: m.id, orgId, userId: "user-7" }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("rejects unconfirm of a rejected match", async () => {
    const m = await makeMatch("needs_review");
    await rejectMatch(prisma, { matchId: m.id, orgId, userId: "u", reason: "no" });
    await expect(
      unconfirmMatch(prisma, { matchId: m.id, orgId, userId: "user-7" }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("rejects unconfirm of a deferred match", async () => {
    const m = await makeMatch("needs_review");
    await deferMatch(prisma, { matchId: m.id, orgId, userId: "u" });
    await expect(
      unconfirmMatch(prisma, { matchId: m.id, orgId, userId: "user-7" }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("enforces org isolation", async () => {
    const m = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-1" });
    await expect(
      unconfirmMatch(prisma, { matchId: m.id, orgId: otherOrgId, userId: "intruder" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

// Unmapped is the engine's "no target found" verdict. Before this policy widening
// the only path forward was forcing a retarget via editMatch — reviewers couldn't
// dismiss an unmapped row as out-of-scope without first inventing a fake target.
// The product flow now treats unmapped as fully reviewable: Reject (out of scope),
// Defer (revisit later), or Edit (assign a target). REVIEWABLE_STATUSES gates all
// three; this group is the regression net.
describe("unmapped is reviewable (P2 — policy widen)", () => {
  it("rejectMatch transitions unmapped → rejected and records previousStatus=unmapped", async () => {
    const m = await makeMatch("unmapped");
    const updated = await rejectMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-um",
      reason: "doc is out of scope",
    });
    expect(updated.status).toBe("rejected");
    expect(updated.decidedBy).toBe("human");
    const log = await prisma.matchDecisionLog.findFirstOrThrow({ where: { matchId: m.id } });
    expect(log.previousStatus).toBe("unmapped");
    expect(log.newStatus).toBe("rejected");
    expect(log.decision).toBe("rejected");
  });

  it("deferMatch transitions unmapped → deferred", async () => {
    const m = await makeMatch("unmapped");
    const updated = await deferMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-um",
      reason: "revisit after Q3",
    });
    expect(updated.status).toBe("deferred");
    expect(updated.decidedBy).toBe("human");
    const log = await prisma.matchDecisionLog.findFirstOrThrow({ where: { matchId: m.id } });
    expect(log.previousStatus).toBe("unmapped");
    expect(log.newStatus).toBe("deferred");
  });

  it("editMatch retargets an unmapped match and switches to confirmed", async () => {
    const m = await makeMatch("unmapped", { repoId: null });
    const updated = await editMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-um",
      repoId: altRepoId,
      reason: "Found the right repo manually",
    });
    expect(updated.status).toBe("confirmed");
    expect(updated.repoId).toBe(altRepoId);
  });

  it("rejectMatch on unmapped dismisses any open proposal", async () => {
    const m = await makeMatch("unmapped");
    const p = await prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId: m.id,
        docSourceId: m.docSourceId,
        triggeringState: "drifting",
        status: "open",
      },
    });
    await rejectMatch(prisma, { matchId: m.id, orgId, userId: "u", reason: "out of scope" });
    const after = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.status).toBe("dismissed");
    expect(after.dismissedReason).toBe("match_rejected");
  });
});

describe("editMatch", () => {
  it("retargets repo and confirms the match", async () => {
    const m = await makeMatch("needs_review", { repoId });
    const updated = await editMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-4",
      repoId: altRepoId,
      reason: "Correct repo is the new platform service",
    });
    expect(updated.status).toBe("confirmed");
    expect(updated.repoId).toBe(altRepoId);
    expect(updated.decidedBy).toBe("human");
  });

  it("can attach a spec via edit", async () => {
    const m = await makeMatch("needs_review");
    const updated = await editMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-4",
      specId,
      reason: "Doc covers OpenAPI spec",
    });
    expect(updated.specId).toBe(specId);
    expect(updated.status).toBe("confirmed");
  });

  it("logs decision=edited with the new repo recorded", async () => {
    const m = await makeMatch("needs_review", { repoId });
    await editMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-4",
      repoId: altRepoId,
      reason: "Retarget",
    });
    const log = await prisma.matchDecisionLog.findFirstOrThrow({ where: { matchId: m.id } });
    expect(log.decision).toBe("edited");
    expect(log.repoId).toBe(altRepoId);
    expect(log.previousStatus).toBe("needs_review");
    expect(log.newStatus).toBe("confirmed");
  });

  // P2.2 — Edit is allowed on confirmed so a reviewer who confirmed the wrong
  // target can fix it without round-tripping through Re-open. Status stays
  // confirmed; only the target ids and the audit log change.
  it("retargets a confirmed match and keeps it confirmed", async () => {
    const m = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-4" });
    const updated = await editMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-4",
      repoId: altRepoId,
      reason: "wrong target",
    });
    expect(updated.status).toBe("confirmed");
    expect(updated.repoId).toBe(altRepoId);
    const log = await prisma.matchDecisionLog.findFirst({
      where: { matchId: m.id, decision: "edited" },
      orderBy: { decidedAt: "desc" },
    });
    expect(log?.previousStatus).toBe("confirmed");
    expect(log?.newStatus).toBe("confirmed");
  });

  // B3.5 — editMatch accepts auto_linked so reviewers can correct a
  // high-confidence-but-wrong match without the reject-then-relink dance.
  // Confirmed is now editable too (P2.2). rejected/deferred remain locked.
  describe("editable-status policy (B3.5)", () => {
    it("accepts an edit on an auto_linked match and switches to confirmed", async () => {
      const m = await makeMatch("auto_linked", { repoId });
      const updated = await editMatch(prisma, {
        matchId: m.id,
        orgId,
        userId: "user-5",
        repoId: altRepoId,
        reason: "Engine picked the wrong sibling repo",
      });
      expect(updated.status).toBe("confirmed");
      expect(updated.repoId).toBe(altRepoId);
      expect(updated.decidedBy).toBe("human");
    });

    it("rejects edit of a rejected match", async () => {
      const m = await makeMatch("needs_review");
      await rejectMatch(prisma, { matchId: m.id, orgId, userId: "u", reason: "no" });
      await expect(
        editMatch(prisma, { matchId: m.id, orgId, userId: "u", repoId: altRepoId, reason: "x" }),
      ).rejects.toBeInstanceOf(ConflictError);
    });

    it("rejects edit of a deferred match", async () => {
      const m = await makeMatch("needs_review");
      await deferMatch(prisma, { matchId: m.id, orgId, userId: "u" });
      await expect(
        editMatch(prisma, { matchId: m.id, orgId, userId: "u", repoId: altRepoId, reason: "x" }),
      ).rejects.toBeInstanceOf(ConflictError);
    });
  });

  // B3.1 — target-switch correctness. The route always sends all three target
  // fields with explicit nulls for the non-target kinds; if editMatch treated
  // null as "preserve" (the old `??` semantics), a kind switch would silently
  // keep the previous side, producing a match with two targets at once.
  describe("target-switch (B3.1 regression)", () => {
    it("repo → spec switch clears repoId", async () => {
      const m = await makeMatch("needs_review", { repoId });
      const updated = await editMatch(prisma, {
        matchId: m.id,
        orgId,
        userId: "user-4",
        repoId: null,
        specId,
        serviceId: null,
        reason: "Doc actually documents the OpenAPI spec, not the repo",
      });
      expect(updated.repoId).toBeNull();
      expect(updated.specId).toBe(specId);
      expect(updated.status).toBe("confirmed");
    });

    it("spec → repo switch clears specId", async () => {
      // Seed a fresh match that already has a spec target (skip the editMatch
      // round-trip — confirmed status would block the kind switch under test).
      const ds = await prisma.docSource.create({
        data: {
          orgId,
          provider: "confluence",
          externalId: `ext-spec2repo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          title: "Doc",
        },
      });
      const seeded = await prisma.docCodeMatch.create({
        data: {
          orgId,
          docSourceId: ds.id,
          specId,
          repoId: null,
          status: "needs_review",
          docType: "service",
          score: 60,
          decidedBy: "system",
        },
      });

      const switched = await editMatch(prisma, {
        matchId: seeded.id,
        orgId,
        userId: "user-4",
        repoId: altRepoId,
        specId: null,
        serviceId: null,
        reason: "Reviewer corrected: doc is about repo, not spec",
      });
      expect(switched.repoId).toBe(altRepoId);
      expect(switched.specId).toBeNull();
    });

    it("omitted fields preserve existing values (undefined ≠ null)", async () => {
      // Reviewer only changes the reason / repo, doesn't touch spec.
      // Pre-seed a match that has a spec attached so we can prove preservation.
      const ds = await prisma.docSource.create({
        data: {
          orgId,
          provider: "confluence",
          externalId: `ext-preserve-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          title: "Doc",
        },
      });
      const seeded = await prisma.docCodeMatch.create({
        data: {
          orgId,
          docSourceId: ds.id,
          repoId,
          specId,
          status: "needs_review",
          docType: "service",
          score: 60,
          decidedBy: "system",
        },
      });

      const updated = await editMatch(prisma, {
        matchId: seeded.id,
        orgId,
        userId: "user-4",
        repoId: altRepoId,
        // specId omitted — undefined must mean "preserve existing"
        reason: "Repo correction only",
      });
      expect(updated.repoId).toBe(altRepoId);
      expect(updated.specId).toBe(specId);
    });
  });

  // B3.2 — cross-org target validation. Without this, a reviewer in org A
  // could send a repoId/specId/serviceId from org B and have it stored.
  // Downstream evidence resolution joins by id only, not by orgId, so the
  // foreign target would surface in the panel.
  describe("cross-org target validation (B3.2 regression)", () => {
    it("rejects a foreign repoId", async () => {
      const foreignRepo = await prisma.repository.create({
        data: {
          orgId: otherOrgId,
          githubRepoId: BigInt(Date.now() + 1000),
          name: `foreign-${RUN_ID}`,
          fullName: `o/foreign-${RUN_ID}`,
        },
      });
      try {
        const m = await makeMatch("needs_review");
        await expect(
          editMatch(prisma, {
            matchId: m.id,
            orgId,
            userId: "user-4",
            repoId: foreignRepo.id,
            reason: "x",
          }),
        ).rejects.toBeInstanceOf(NotFoundError);
        const fresh = await prisma.docCodeMatch.findUniqueOrThrow({ where: { id: m.id } });
        expect(fresh.status).toBe("needs_review");
        expect(fresh.repoId).not.toBe(foreignRepo.id);
      } finally {
        await prisma.repository.delete({ where: { id: foreignRepo.id } });
      }
    });

    it("rejects a foreign specId", async () => {
      const foreignSpec = await prisma.spec.create({
        data: {
          orgId: otherOrgId,
          source: "github",
          externalId: `foreign-${RUN_ID}.yaml`,
          title: "foreign spec",
        },
      });
      try {
        const m = await makeMatch("needs_review");
        await expect(
          editMatch(prisma, {
            matchId: m.id,
            orgId,
            userId: "user-4",
            repoId: null,
            specId: foreignSpec.id,
            serviceId: null,
            reason: "x",
          }),
        ).rejects.toBeInstanceOf(NotFoundError);
      } finally {
        await prisma.spec.delete({ where: { id: foreignSpec.id } });
      }
    });
  });
});

describe("cross-org isolation", () => {
  it("approveMatch from another org throws NotFoundError", async () => {
    const m = await makeMatch("needs_review");
    await expect(
      approveMatch(prisma, { matchId: m.id, orgId: otherOrgId, userId: "intruder" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("rejectMatch from another org leaves the match unchanged", async () => {
    const m = await makeMatch("needs_review");
    await expect(
      rejectMatch(prisma, { matchId: m.id, orgId: otherOrgId, userId: "intruder", reason: "x" }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const fresh = await prisma.docCodeMatch.findUniqueOrThrow({ where: { id: m.id } });
    expect(fresh.status).toBe("needs_review");
  });

  it("editMatch from another org throws NotFoundError", async () => {
    const m = await makeMatch("needs_review");
    await expect(
      editMatch(prisma, {
        matchId: m.id,
        orgId: otherOrgId,
        userId: "intruder",
        repoId: altRepoId,
        reason: "x",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("freshness eligibility gate", () => {
  it("returns true only for auto_linked and confirmed", () => {
    expect(isFreshnessEligible("auto_linked")).toBe(true);
    expect(isFreshnessEligible("confirmed")).toBe(true);
    expect(isFreshnessEligible("needs_review")).toBe(false);
    expect(isFreshnessEligible("rejected")).toBe(false);
    expect(isFreshnessEligible("deferred")).toBe(false);
    expect(isFreshnessEligible("unmapped")).toBe(false);
  });

  it("freshnessEligibleStatusFilter excludes rejected matches at query time", async () => {
    await makeMatch("auto_linked");
    const m2 = await makeMatch("needs_review");
    await rejectMatch(prisma, { matchId: m2.id, orgId, userId: "u", reason: "x" });
    const m3 = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: m3.id, orgId, userId: "u" });

    const eligible = await prisma.docCodeMatch.findMany({
      where: { orgId, ...freshnessEligibleStatusFilter },
    });
    expect(eligible).toHaveLength(2);
    expect(eligible.every((m) => FRESHNESS_ELIGIBLE_STATUSES.includes(m.status))).toBe(true);
  });

  it("deferred matches are excluded from freshness queries even though they remain visible elsewhere", async () => {
    const m = await makeMatch("needs_review");
    await deferMatch(prisma, { matchId: m.id, orgId, userId: "u" });

    const all = await prisma.docCodeMatch.findMany({ where: { orgId } });
    const eligible = await prisma.docCodeMatch.findMany({
      where: { orgId, ...freshnessEligibleStatusFilter },
    });
    expect(all.length).toBe(1);
    expect(eligible.length).toBe(0);
  });
});

describe("orphan proposal cascade (BUG #2 regression)", () => {
  // When a reviewer rejects or defers a match, any open DocUpdateProposal that
  // was created off that match's prior trusted state must be auto-dismissed —
  // otherwise the review queue keeps surfacing a proposal whose underlying
  // link the reviewer just disowned.

  async function seedOpenProposal(matchId: string, docSourceId: string) {
    return prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        triggeringState: "drifting",
        status: "open",
        changeSummary: "code moved",
      },
    });
  }

  it("rejectMatch dismisses any open proposal on the same match", async () => {
    const m = await makeMatch("needs_review");
    const p = await seedOpenProposal(m.id, m.docSourceId);

    await rejectMatch(prisma, { matchId: m.id, orgId, userId: "u", reason: "wrong" });

    const after = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.status).toBe("dismissed");
    expect(after.dismissedReason).toBe("match_rejected");
  });

  it("deferMatch dismisses any open proposal with reason=match_deferred", async () => {
    const m = await makeMatch("needs_review");
    const p = await seedOpenProposal(m.id, m.docSourceId);

    await deferMatch(prisma, { matchId: m.id, orgId, userId: "u", reason: "later" });

    const after = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.status).toBe("dismissed");
    expect(after.dismissedReason).toBe("match_deferred");
  });

  it("approveMatch does NOT dismiss the open proposal — match is still trusted, drift signal remains valid", async () => {
    const m = await makeMatch("needs_review");
    const p = await seedOpenProposal(m.id, m.docSourceId);

    await approveMatch(prisma, { matchId: m.id, orgId, userId: "u" });

    const after = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.status).toBe("open");
    expect(after.dismissedReason).toBeNull();
  });

  it("does not touch already-dismissed or applied proposals", async () => {
    const m = await makeMatch("needs_review");
    const dismissed = await prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId: m.id,
        docSourceId: m.docSourceId,
        triggeringState: "drifting",
        status: "dismissed",
        dismissedReason: "user_dismissed",
      },
    });

    await rejectMatch(prisma, { matchId: m.id, orgId, userId: "u", reason: "x" });

    const after = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: dismissed.id } });
    expect(after.status).toBe("dismissed");
    expect(after.dismissedReason).toBe("user_dismissed"); // not overwritten
  });

  it("cross-org: rejecting org A's match leaves org B's open proposal untouched (P1.5 belt-and-suspenders)", async () => {
    // Today the cascade is keyed on matchId (a globally unique UUID FK), so
    // cross-org leakage is structurally impossible. This test is the canary:
    // if a future refactor changes the cascade query to use a non-globally-
    // unique key (e.g. (orgId, externalMatchId) compound) and forgets to
    // include orgId in the WHERE, this test will catch the leak.
    const matchA = await makeMatch("needs_review");
    const propA = await prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId: matchA.id,
        docSourceId: matchA.docSourceId,
        triggeringState: "drifting",
        status: "open",
      },
    });

    // Seed a parallel match + open proposal in the OTHER org.
    const otherDs = await prisma.docSource.create({
      data: {
        orgId: otherOrgId,
        provider: "confluence",
        externalId: `ext-other-${RUN_ID}-${Date.now()}`,
        title: "Other-org doc",
      },
    });
    const matchB = await prisma.docCodeMatch.create({
      data: {
        orgId: otherOrgId,
        docSourceId: otherDs.id,
        repoId: null,
        status: "auto_linked",
        docType: "service",
        score: 90,
        decidedBy: "system",
      },
    });
    const propB = await prisma.docUpdateProposal.create({
      data: {
        orgId: otherOrgId,
        matchId: matchB.id,
        docSourceId: otherDs.id,
        triggeringState: "drifting",
        status: "open",
      },
    });

    try {
      await rejectMatch(prisma, { matchId: matchA.id, orgId, userId: "u", reason: "x" });

      const afterA = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: propA.id } });
      expect(afterA.status).toBe("dismissed");
      expect(afterA.dismissedReason).toBe("match_rejected");

      const afterB = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: propB.id } });
      expect(afterB.status).toBe("open");
      expect(afterB.dismissedReason).toBeNull();
    } finally {
      // beforeEach only cleans the primary org — clean other-org artefacts
      // here so subsequent tests are not contaminated.
      await prisma.docUpdateProposal.deleteMany({ where: { orgId: otherOrgId } });
      await prisma.docCodeMatch.deleteMany({ where: { orgId: otherOrgId } });
      await prisma.docSource.deleteMany({ where: { orgId: otherOrgId } });
    }
  });
});

describe("audit trail invariants", () => {
  it("every action produces exactly one MatchDecisionLog row", async () => {
    const m1 = await makeMatch("needs_review");
    const m2 = await makeMatch("needs_review");
    const m3 = await makeMatch("needs_review");
    const m4 = await makeMatch("needs_review");

    await approveMatch(prisma, { matchId: m1.id, orgId, userId: "u" });
    await rejectMatch(prisma, { matchId: m2.id, orgId, userId: "u", reason: "no" });
    await deferMatch(prisma, { matchId: m3.id, orgId, userId: "u" });
    await editMatch(prisma, { matchId: m4.id, orgId, userId: "u", repoId: altRepoId, reason: "r" });

    const counts = await Promise.all(
      [m1.id, m2.id, m3.id, m4.id].map((id) =>
        prisma.matchDecisionLog.count({ where: { matchId: id } }),
      ),
    );
    expect(counts).toEqual([1, 1, 1, 1]);
  });

  it("decidedByUserId is preserved on every audit entry", async () => {
    const m = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-audit-99" });
    const log = await prisma.matchDecisionLog.findFirstOrThrow({ where: { matchId: m.id } });
    expect(log.decidedByUserId).toBe("user-audit-99");
  });
});

// B4 — auto_linked review parity + edit-retarget proposal cascade.
//
// Before B4: auto_linked matches were a one-way street — humans could neither
// approve, reject, nor defer them, and editing was the only escape. That left
// reviewers stranded when an auto_linked match was wrong but had no retarget
// candidate (e.g. a doc that should never link to anything). B4.1/B4.3 widen
// the gate; B4.2 adds the missing proposal cascade on retarget so a freshly
// retargeted match cannot leave a stale proposal hanging in the review queue.
describe("B4 — auto_linked is reviewable", () => {
  it("rejectMatch on auto_linked transitions to rejected (B4.1)", async () => {
    const m = await makeMatch("auto_linked");
    const updated = await rejectMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-b4",
      reason: "engine guess was wrong, no correct target",
    });
    expect(updated.status).toBe("rejected");
    expect(updated.decidedBy).toBe("human");
    const log = await prisma.matchDecisionLog.findFirstOrThrow({ where: { matchId: m.id } });
    expect(log.previousStatus).toBe("auto_linked");
    expect(log.newStatus).toBe("rejected");
  });

  it("deferMatch on auto_linked transitions to deferred (B4.1)", async () => {
    const m = await makeMatch("auto_linked");
    const updated = await deferMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-b4",
      reason: "will revisit",
    });
    expect(updated.status).toBe("deferred");
    expect(updated.decidedBy).toBe("human");
  });

  it("approveMatch on auto_linked transitions to confirmed (B4.3)", async () => {
    const m = await makeMatch("auto_linked");
    const updated = await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-b4" });
    expect(updated.status).toBe("confirmed");
    expect(updated.decidedBy).toBe("human");
    const log = await prisma.matchDecisionLog.findFirstOrThrow({ where: { matchId: m.id } });
    expect(log.previousStatus).toBe("auto_linked");
    expect(log.newStatus).toBe("confirmed");
  });

  it("rejectMatch on auto_linked dismisses any open proposal (cascade still fires)", async () => {
    const m = await makeMatch("auto_linked");
    const p = await prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId: m.id,
        docSourceId: m.docSourceId,
        triggeringState: "drifting",
        status: "open",
      },
    });
    await rejectMatch(prisma, { matchId: m.id, orgId, userId: "u", reason: "x" });
    const after = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.status).toBe("dismissed");
    expect(after.dismissedReason).toBe("match_rejected");
  });

  it("locked statuses (confirmed/rejected/deferred) still throw ConflictError on review actions", async () => {
    const mc = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: mc.id, orgId, userId: "u" });
    await expect(
      rejectMatch(prisma, { matchId: mc.id, orgId, userId: "u", reason: "x" }),
    ).rejects.toBeInstanceOf(ConflictError);

    const mr = await makeMatch("needs_review");
    await rejectMatch(prisma, { matchId: mr.id, orgId, userId: "u", reason: "x" });
    await expect(
      approveMatch(prisma, { matchId: mr.id, orgId, userId: "u" }),
    ).rejects.toBeInstanceOf(ConflictError);

    const md = await makeMatch("needs_review");
    await deferMatch(prisma, { matchId: md.id, orgId, userId: "u" });
    await expect(
      rejectMatch(prisma, { matchId: md.id, orgId, userId: "u", reason: "x" }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("B4.2 — editMatch dismisses open proposals on target change", () => {
  // The retargeted match's repoId/specId/serviceId no longer matches the
  // commits/summary captured on the open proposal. Surface a fresh proposal
  // on the next freshness recompute instead of confusing reviewers with a
  // proposal whose evidence describes a target that's no longer linked.

  it("dismisses any open proposal when the target changes", async () => {
    const m = await makeMatch("auto_linked", { repoId });
    const p = await prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId: m.id,
        docSourceId: m.docSourceId,
        triggeringState: "drifting",
        status: "open",
        changeSummary: "old-target commits",
      },
    });

    await editMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "u",
      repoId: altRepoId,
      reason: "Doc actually documents a different repo",
    });

    const after = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.status).toBe("dismissed");
    expect(after.dismissedReason).toBe("match_retargeted");
  });

  it("does NOT dismiss proposals when only the reason changes (no target shift)", async () => {
    const m = await makeMatch("auto_linked", { repoId });
    const p = await prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId: m.id,
        docSourceId: m.docSourceId,
        triggeringState: "drifting",
        status: "open",
      },
    });

    // Pass the same repoId — the route would do this if the reviewer only
    // edited the reason field. Cascade must not fire.
    await editMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "u",
      repoId,
      reason: "Reviewer reaffirms the existing target after closer look",
    });

    const after = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.status).toBe("open");
    expect(after.dismissedReason).toBeNull();
  });

  it("kind switch (repo → spec) dismisses open proposals", async () => {
    const m = await makeMatch("needs_review", { repoId });
    const p = await prisma.docUpdateProposal.create({
      data: {
        orgId,
        matchId: m.id,
        docSourceId: m.docSourceId,
        triggeringState: "stale",
        status: "open",
      },
    });

    await editMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "u",
      repoId: null,
      specId,
      serviceId: null,
      reason: "Doc covers OpenAPI spec, not the repo",
    });

    const after = await prisma.docUpdateProposal.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.status).toBe("dismissed");
    expect(after.dismissedReason).toBe("match_retargeted");
  });
});

describe("B4.4 — reason-only edit still writes audit log", () => {
  it("editMatch with same target ids and only a new reason emits a MatchDecisionLog row", async () => {
    // Guards against a future "skip when no diff" optimization that would
    // silently drop the audit entry, breaking the "every human decision is
    // logged" invariant. The reason field is itself the decision artifact.
    const m = await makeMatch("auto_linked", { repoId });

    await editMatch(prisma, {
      matchId: m.id,
      orgId,
      userId: "user-b4-4",
      repoId,
      specId: null,
      serviceId: null,
      reason: "Reviewer confirms target after closer review of repo structure",
    });

    const logs = await prisma.matchDecisionLog.findMany({ where: { matchId: m.id } });
    expect(logs).toHaveLength(1);
    expect(logs[0]!.decision).toBe("edited");
    expect(logs[0]!.previousStatus).toBe("auto_linked");
    expect(logs[0]!.newStatus).toBe("confirmed");
    expect(logs[0]!.reason).toBe(
      "Reviewer confirms target after closer review of repo structure",
    );
  });
});
