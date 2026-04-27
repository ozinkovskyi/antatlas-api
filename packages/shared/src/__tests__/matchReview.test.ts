import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient, type MatchStatus } from "@prisma/client";
import {
  approveMatch,
  rejectMatch,
  deferMatch,
  editMatch,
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
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: "user-test" },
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

  it("rejects approval of an auto_linked match (only needs_review eligible)", async () => {
    const m = await makeMatch("auto_linked");
    await expect(
      approveMatch(prisma, { matchId: m.id, orgId, userId: "user-1" }),
    ).rejects.toBeInstanceOf(ConflictError);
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

  it("rejects edit of an already-confirmed match", async () => {
    const m = await makeMatch("needs_review");
    await approveMatch(prisma, { matchId: m.id, orgId, userId: "user-4" });
    await expect(
      editMatch(prisma, { matchId: m.id, orgId, userId: "user-4", repoId: altRepoId, reason: "x" }),
    ).rejects.toBeInstanceOf(ConflictError);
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
