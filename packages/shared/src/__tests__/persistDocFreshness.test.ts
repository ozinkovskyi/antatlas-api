import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient, type MatchStatus } from "@prisma/client";
import { persistDocFreshness } from "../matching/persistDocFreshness.js";

const prisma = new PrismaClient();
const RUN_ID = `fresh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const day = (n: number) => new Date(Date.UTC(2026, 0, n));

let orgId: string;
let docSourceId: string;
let repoId: string;

async function makeMatch(status: MatchStatus): Promise<string> {
  const m = await prisma.docCodeMatch.create({
    data: { orgId, docSourceId, repoId, status, docType: "service", score: 80 },
  });
  return m.id;
}

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: "user-test" },
  });
  orgId = org.id;
  docSourceId = (
    await prisma.docSource.create({
      data: { orgId, provider: "confluence", externalId: `ext-${RUN_ID}`, title: "Doc" },
    })
  ).id;
  repoId = (
    await prisma.repository.create({
      data: { orgId, githubRepoId: BigInt(Date.now()), name: `r-${RUN_ID}`, fullName: `o/r-${RUN_ID}` },
    })
  ).id;
});

afterAll(async () => {
  if (orgId) await prisma.organization.delete({ where: { id: orgId } });
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.docFreshnessState.deleteMany({ where: { orgId } });
  await prisma.docCodeMatch.deleteMany({ where: { orgId } });
});

describe("persistDocFreshness — trusted matches", () => {
  it("writes fresh row for auto_linked match with doc updated after repo change", async () => {
    const matchId = await makeMatch("auto_linked");
    const row = await persistDocFreshness(prisma, {
      orgId,
      docSourceId,
      matchId,
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(20),
      lastRelevantRepoChangeAt: day(10),
      lastRelevantSpecChangeAt: null,
    });
    expect(row).not.toBeNull();
    expect(row!.state).toBe("fresh");
    expect(row!.matchId).toBe(matchId);
    expect(row!.computedAt).toBeInstanceOf(Date);
  });

  it("writes drifting row for confirmed match with 10-day repo lag", async () => {
    const matchId = await makeMatch("confirmed");
    const row = await persistDocFreshness(prisma, {
      orgId,
      docSourceId,
      matchId,
      matchStatus: "confirmed",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(11),
      lastRelevantSpecChangeAt: null,
    });
    expect(row!.state).toBe("drifting");
    expect(row!.lastRelevantRepoChangeAt).toEqual(day(11));
  });

  it("writes stale row for confirmed match with 60-day spec lag", async () => {
    const matchId = await makeMatch("confirmed");
    const row = await persistDocFreshness(prisma, {
      orgId,
      docSourceId,
      matchId,
      matchStatus: "confirmed",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: null,
      lastRelevantSpecChangeAt: day(60),
    });
    expect(row!.state).toBe("stale");
    expect(row!.lastRelevantSpecChangeAt).toEqual(day(60));
    expect(row!.reason).toContain("spec");
  });

  it("upserts on (orgId, docSourceId) — second write replaces the first", async () => {
    const matchId = await makeMatch("auto_linked");

    const first = await persistDocFreshness(prisma, {
      orgId, docSourceId, matchId,
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(20),
      lastRelevantRepoChangeAt: day(10),
      lastRelevantSpecChangeAt: null,
    });
    const second = await persistDocFreshness(prisma, {
      orgId, docSourceId, matchId,
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(50),
      lastRelevantSpecChangeAt: null,
    });

    expect(first!.id).toBe(second!.id);
    expect(second!.state).toBe("stale");
    const all = await prisma.docFreshnessState.findMany({ where: { orgId, docSourceId } });
    expect(all).toHaveLength(1);
  });
});

describe("persistDocFreshness — untrusted matches", () => {
  it("writes unknown row for needs_review match", async () => {
    const matchId = await makeMatch("needs_review");
    const row = await persistDocFreshness(prisma, {
      orgId, docSourceId, matchId,
      matchStatus: "needs_review",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(50),
      lastRelevantSpecChangeAt: null,
    });
    expect(row!.state).toBe("unknown");
  });

  it("writes unknown row for unmapped doc with no match", async () => {
    const row = await persistDocFreshness(prisma, {
      orgId, docSourceId, matchId: null,
      matchStatus: "unmapped",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: null,
      lastRelevantSpecChangeAt: null,
    });
    expect(row!.state).toBe("unknown");
    expect(row!.matchId).toBeNull();
  });
});

describe("persistDocFreshness — rejected/deferred matches are ignored", () => {
  it("returns null and writes NO row for rejected match", async () => {
    const matchId = await makeMatch("rejected");
    const row = await persistDocFreshness(prisma, {
      orgId, docSourceId, matchId,
      matchStatus: "rejected",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(50),
      lastRelevantSpecChangeAt: null,
    });
    expect(row).toBeNull();
    const count = await prisma.docFreshnessState.count({ where: { orgId, docSourceId } });
    expect(count).toBe(0);
  });

  it("returns null and writes NO row for deferred match", async () => {
    const matchId = await makeMatch("deferred");
    const row = await persistDocFreshness(prisma, {
      orgId, docSourceId, matchId,
      matchStatus: "deferred",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(50),
      lastRelevantSpecChangeAt: null,
    });
    expect(row).toBeNull();
  });

  it("rejected after a prior fresh write — existing row is NOT overwritten", async () => {
    const matchId = await makeMatch("auto_linked");

    await persistDocFreshness(prisma, {
      orgId, docSourceId, matchId,
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(20),
      lastRelevantRepoChangeAt: day(10),
      lastRelevantSpecChangeAt: null,
    });

    await prisma.docCodeMatch.update({ where: { id: matchId }, data: { status: "rejected" } });

    const result = await persistDocFreshness(prisma, {
      orgId, docSourceId, matchId,
      matchStatus: "rejected",
      lastDocUpdateAt: day(20),
      lastRelevantRepoChangeAt: day(10),
      lastRelevantSpecChangeAt: null,
    });
    expect(result).toBeNull();

    const stillFresh = await prisma.docFreshnessState.findUniqueOrThrow({
      where: { orgId_docSourceId: { orgId, docSourceId } },
    });
    expect(stillFresh.state).toBe("fresh");
  });
});

describe("persistDocFreshness — spec-only drift", () => {
  it("doc not updated after spec change → drifting via spec only", async () => {
    const matchId = await makeMatch("auto_linked");
    const row = await persistDocFreshness(prisma, {
      orgId, docSourceId, matchId,
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: null,
      lastRelevantSpecChangeAt: day(15),
    });
    expect(row!.state).toBe("drifting");
    expect(row!.lastRelevantRepoChangeAt).toBeNull();
    expect(row!.lastRelevantSpecChangeAt).toEqual(day(15));
  });

  it("doc not updated after spec change for >30 days → stale via spec only", async () => {
    const matchId = await makeMatch("confirmed");
    const row = await persistDocFreshness(prisma, {
      orgId, docSourceId, matchId,
      matchStatus: "confirmed",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: null,
      lastRelevantSpecChangeAt: day(45),
    });
    expect(row!.state).toBe("stale");
  });
});
