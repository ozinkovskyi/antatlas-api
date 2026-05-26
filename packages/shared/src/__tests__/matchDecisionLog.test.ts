import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const RUN_ID = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId: string;
let docSourceId: string;
let repoId: string;
let matchId: string;

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `log-${RUN_ID}`, createdByClerkUserId: `user-test-` + RUN_ID },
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

  matchId = (
    await prisma.docCodeMatch.create({
      data: { orgId, docSourceId, repoId, status: "auto_linked", docType: "service", score: 92 },
    })
  ).id;
});

afterAll(async () => {
  if (orgId) await prisma.organization.delete({ where: { id: orgId } });
  await prisma.$disconnect();
});

describe("MatchDecisionLog — auto decisions", () => {
  it("logs an auto_linked system decision with full signals snapshot", async () => {
    const snapshot = [
      { type: "repo_url", source: "regex", value: "github.com/o/r", weight: 1.0 },
      { type: "file_path", source: "regex", value: "src/api.ts", weight: 0.9 },
    ];

    const log = await prisma.matchDecisionLog.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        repoId,
        previousStatus: null,
        newStatus: "auto_linked",
        score: 90,
        signalsSnapshot: snapshot,
        decision: "auto_linked",
        decidedBy: "system",
      },
    });

    expect(log.id).toBeTruthy();
    expect(log.decidedBy).toBe("system");
    expect(log.decision).toBe("auto_linked");
    expect(log.previousStatus).toBeNull();
    expect(log.newStatus).toBe("auto_linked");
    expect(log.decidedAt).toBeInstanceOf(Date);
    expect(log.decidedByUserId).toBeNull();
  });

  it("logs an auto_unmapped system decision when score is too low", async () => {
    const log = await prisma.matchDecisionLog.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        repoId,
        previousStatus: null,
        newStatus: "unmapped",
        score: 25,
        signalsSnapshot: [{ type: "doc_link", weight: 0.25 }],
        decision: "auto_unmapped",
        decidedBy: "system",
      },
    });

    expect(log.decision).toBe("auto_unmapped");
    expect(log.newStatus).toBe("unmapped");
    expect(log.decidedBy).toBe("system");
    expect(log.score).toBe(25);
  });
});

describe("MatchDecisionLog — human decisions", () => {
  it("logs an accepted human review with userId and reason", async () => {
    const log = await prisma.matchDecisionLog.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        repoId,
        previousStatus: "needs_review",
        newStatus: "auto_linked",
        score: 65,
        signalsSnapshot: [{ type: "repo_name", weight: 0.65 }],
        decision: "accepted",
        decidedBy: "human",
        decidedByUserId: "clerk-user-abc",
        reason: "Confirmed correct after checking architecture diagram",
      },
    });

    expect(log.decidedBy).toBe("human");
    expect(log.decidedByUserId).toBe("clerk-user-abc");
    expect(log.previousStatus).toBe("needs_review");
    expect(log.newStatus).toBe("auto_linked");
    expect(log.reason).toContain("architecture diagram");
  });

  it("logs an edited human decision (status changed manually)", async () => {
    const log = await prisma.matchDecisionLog.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        repoId,
        previousStatus: "auto_linked",
        newStatus: "needs_review",
        score: 80,
        signalsSnapshot: [{ type: "repo_url", weight: 0.8 }],
        decision: "edited",
        decidedBy: "human",
        decidedByUserId: "clerk-user-edit",
        reason: "Demoting — wrong service variant",
      },
    });

    expect(log.decision).toBe("edited");
    expect(log.previousStatus).toBe("auto_linked");
    expect(log.newStatus).toBe("needs_review");
  });
});

describe("MatchDecisionLog — signalsSnapshot is preserved", () => {
  it("round-trips a complex signal array through JSON without loss", async () => {
    const snapshot = [
      {
        type: "repo_url",
        source: "regex",
        value: "https://github.com/acme/service-x",
        weight: 1.0,
        evidenceText: "see https://github.com/acme/service-x",
        evidenceLocation: "page-id-9:offset 120-160",
      },
      {
        type: "file_path",
        source: "regex",
        value: "packages/api/src/routes/x.ts",
        weight: 0.9,
        evidenceText: "handler at packages/api/src/routes/x.ts",
        evidenceLocation: "section: Implementation",
      },
      {
        type: "llm_semantic_support",
        source: "llm",
        value: "doc describes service-x architecture",
        weight: 0.7,
        evidenceText: "LLM rationale: title + body strongly suggest service-x",
        evidenceLocation: "title + body",
      },
    ];

    const created = await prisma.matchDecisionLog.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        repoId,
        previousStatus: null,
        newStatus: "auto_linked",
        score: 100,
        signalsSnapshot: snapshot,
        decision: "auto_linked",
        decidedBy: "system",
      },
    });

    const fetched = await prisma.matchDecisionLog.findUniqueOrThrow({ where: { id: created.id } });
    expect(fetched.signalsSnapshot).toEqual(snapshot);
    const arr = fetched.signalsSnapshot as Array<{ type: string; weight: number; evidenceText?: string }>;
    expect(arr).toHaveLength(3);
    expect(arr[2]!.type).toBe("llm_semantic_support");
    expect(arr[2]!.evidenceText).toContain("LLM rationale");
  });

  it("snapshot is immutable — later signal mutations do not change the log", async () => {
    const snapshot = [{ type: "repo_url", weight: 1.0, value: "github.com/o/r" }];
    const log = await prisma.matchDecisionLog.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        repoId,
        previousStatus: null,
        newStatus: "auto_linked",
        score: 100,
        signalsSnapshot: snapshot,
        decision: "auto_linked",
        decidedBy: "system",
      },
    });

    snapshot[0]!.value = "github.com/different/repo";

    const fetched = await prisma.matchDecisionLog.findUniqueOrThrow({ where: { id: log.id } });
    const arr = fetched.signalsSnapshot as Array<{ value: string }>;
    expect(arr[0]!.value).toBe("github.com/o/r");
  });
});

describe("MatchDecisionLog — rejected matches", () => {
  it("logs a rejected decision with reason", async () => {
    const log = await prisma.matchDecisionLog.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        repoId,
        previousStatus: "needs_review",
        newStatus: "rejected",
        score: 55,
        signalsSnapshot: [{ type: "service_name", weight: 0.55 }],
        decision: "rejected",
        decidedBy: "human",
        decidedByUserId: "clerk-user-reject",
        reason: "Stale — points to deprecated service variant",
      },
    });

    expect(log.decision).toBe("rejected");
    expect(log.newStatus).toBe("rejected");
    expect(log.decidedBy).toBe("human");
    expect(log.reason).toContain("deprecated");
  });

  it("rejected logs are queryable by org for ML labelling later", async () => {
    const allRejects = await prisma.matchDecisionLog.findMany({
      where: { orgId, decision: "rejected" },
    });
    expect(allRejects.length).toBeGreaterThanOrEqual(1);
    expect(allRejects.every((l) => l.decision === "rejected")).toBe(true);
  });
});

describe("MatchDecisionLog — deferred matches", () => {
  it("logs a deferred decision (review postponed)", async () => {
    const log = await prisma.matchDecisionLog.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        repoId,
        previousStatus: "needs_review",
        newStatus: "needs_review",
        score: 60,
        signalsSnapshot: [{ type: "repo_name", weight: 0.6 }],
        decision: "deferred",
        decidedBy: "human",
        decidedByUserId: "clerk-user-defer",
        reason: "Need to discuss with the platform team first",
      },
    });

    expect(log.decision).toBe("deferred");
    expect(log.previousStatus).toBe("needs_review");
    expect(log.newStatus).toBe("needs_review");
    expect(log.decidedBy).toBe("human");
  });

  it("deferred entries do not change the underlying match status — they are an audit-only signal", async () => {
    const before = await prisma.docCodeMatch.findUniqueOrThrow({ where: { id: matchId } });
    await prisma.matchDecisionLog.create({
      data: {
        orgId,
        matchId,
        docSourceId,
        repoId,
        previousStatus: before.status,
        newStatus: before.status,
        score: before.score ?? 0,
        signalsSnapshot: [],
        decision: "deferred",
        decidedBy: "human",
        decidedByUserId: "clerk-user-defer-2",
      },
    });
    const after = await prisma.docCodeMatch.findUniqueOrThrow({ where: { id: matchId } });
    expect(after.status).toBe(before.status);
  });
});

describe("MatchDecisionLog — invariants", () => {
  it("appending logs is non-destructive — earlier entries are preserved across many writes", async () => {
    const before = await prisma.matchDecisionLog.count({ where: { orgId } });
    await prisma.matchDecisionLog.createMany({
      data: [
        {
          orgId,
          matchId,
          docSourceId,
          repoId,
          newStatus: "needs_review",
          score: 50,
          signalsSnapshot: [],
          decision: "auto_linked",
          decidedBy: "system",
        },
        {
          orgId,
          matchId,
          docSourceId,
          repoId,
          previousStatus: "needs_review",
          newStatus: "auto_linked",
          score: 50,
          signalsSnapshot: [],
          decision: "accepted",
          decidedBy: "human",
          decidedByUserId: "u1",
        },
      ],
    });
    const after = await prisma.matchDecisionLog.count({ where: { orgId } });
    expect(after).toBe(before + 2);
  });

  it("logs survive when the underlying match is deleted (matchId set to null)", async () => {
    // Needs its own DocSource: the (T5) @@unique([orgId, docSourceId]) constraint
    // forbids a second match on the shared docSource used by the rest of this file.
    const ephemeralDS = await prisma.docSource.create({
      data: {
        orgId,
        provider: "confluence",
        externalId: `ephemeral-${RUN_ID}-${Date.now()}`,
        title: "Ephemeral",
      },
    });
    const ephemeralMatch = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId: ephemeralDS.id, repoId, status: "auto_linked", docType: "service" },
    });
    const log = await prisma.matchDecisionLog.create({
      data: {
        orgId,
        matchId: ephemeralMatch.id,
        docSourceId: ephemeralDS.id,
        repoId,
        newStatus: "auto_linked",
        score: 100,
        signalsSnapshot: [],
        decision: "auto_linked",
        decidedBy: "system",
      },
    });

    await prisma.docCodeMatch.delete({ where: { id: ephemeralMatch.id } });

    const survivor = await prisma.matchDecisionLog.findUniqueOrThrow({ where: { id: log.id } });
    expect(survivor.matchId).toBeNull();
    expect(survivor.docSourceId).toBe(ephemeralDS.id);
    expect(survivor.decision).toBe("auto_linked");
  });

  it("every recorded decision carries decidedAt and a decidedBy actor", async () => {
    const all = await prisma.matchDecisionLog.findMany({ where: { orgId } });
    expect(all.length).toBeGreaterThan(0);
    for (const log of all) {
      expect(log.decidedAt).toBeInstanceOf(Date);
      expect(["system", "human"]).toContain(log.decidedBy);
      if (log.decidedBy === "human") {
        expect(log.decidedByUserId).toBeTruthy();
      }
    }
  });
});
