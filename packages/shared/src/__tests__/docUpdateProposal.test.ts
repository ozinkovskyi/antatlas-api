import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { maybeCreateProposal } from "../matching/docUpdateProposal.js";

const prisma = new PrismaClient();
const RUN_ID = `proposal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId: string;
let docSourceId: string;
let repoId: string;
let matchId: string;

async function freshMatch() {
  const ds = await prisma.docSource.create({
    data: {
      orgId,
      provider: "confluence",
      externalId: `ext-${RUN_ID}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title: "Doc",
    },
  });
  const m = await prisma.docCodeMatch.create({
    data: { orgId, docSourceId: ds.id, repoId, status: "auto_linked", docType: "service", score: 90 },
  });
  return { docSourceId: ds.id, matchId: m.id };
}

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: "user-test" },
  });
  orgId = org.id;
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
  await prisma.docUpdateProposal.deleteMany({ where: { orgId } });
  await prisma.docCodeMatch.deleteMany({ where: { orgId } });
  await prisma.docSource.deleteMany({ where: { orgId } });
  const fresh = await freshMatch();
  docSourceId = fresh.docSourceId;
  matchId = fresh.matchId;
});

describe("maybeCreateProposal — drift detection", () => {
  it("creates a proposal on fresh → drifting transition", async () => {
    const result = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "fresh",
      newState: "drifting",
    });
    expect(result.reason).toBe("created");
    expect(result.created).not.toBeNull();
    expect(result.created?.triggeringState).toBe("drifting");
    expect(result.created?.status).toBe("open");
  });

  it("creates a proposal on null (no prior state) → stale", async () => {
    const result = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: null,
      newState: "stale",
    });
    expect(result.reason).toBe("created");
    expect(result.created?.triggeringState).toBe("stale");
  });

  it("does not create when newState is fresh (no drift)", async () => {
    const result = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "drifting",
      newState: "fresh",
    });
    expect(result.reason).toBe("no_drift");
    expect(result.created).toBeNull();
  });

  it("does not create when newState is unknown (untrusted/missing data)", async () => {
    const result = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: null,
      newState: "unknown",
    });
    expect(result.reason).toBe("no_drift");
  });

  it("does not re-create after dismissal if drift level is unchanged", async () => {
    const first = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "fresh",
      newState: "drifting",
    });
    await prisma.docUpdateProposal.update({
      where: { id: first.created!.id },
      data: { status: "dismissed", dismissedReason: "won't fix" },
    });

    // Same drift level after dismissal — reviewer already saw it, do not spam.
    const repeat = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "drifting",
      newState: "drifting",
    });
    expect(repeat.reason).toBe("no_transition");
    expect(repeat.created).toBeNull();
  });

  it("dedupes: a second flip while a proposal is open is a no-op", async () => {
    // First transition opens a proposal.
    const first = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "fresh",
      newState: "drifting",
    });
    expect(first.reason).toBe("created");

    // A second compute that thinks the previous state was 'unknown' — still
    // a transition into drift on paper — must NOT spawn a duplicate row.
    const second = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "unknown",
      newState: "drifting",
    });
    expect(second.reason).toBe("already_open");
    expect(second.existing?.id).toBe(first.created?.id);

    const all = await prisma.docUpdateProposal.findMany({ where: { matchId } });
    expect(all).toHaveLength(1);
  });

  it("a new proposal can open after the previous one is dismissed", async () => {
    const first = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "fresh",
      newState: "drifting",
    });
    await prisma.docUpdateProposal.update({
      where: { id: first.created!.id },
      data: { status: "dismissed", dismissedReason: "not relevant" },
    });

    const second = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "drifting",
      newState: "stale",
    });
    expect(second.reason).toBe("created");
    const all = await prisma.docUpdateProposal.findMany({ where: { matchId }, orderBy: { createdAt: "asc" } });
    expect(all).toHaveLength(2);
    expect(all[0].status).toBe("dismissed");
    expect(all[1].status).toBe("open");
  });

  it("persists changeSummary and relatedCommits as provenance", async () => {
    const commits = [
      { sha: "abc1234", message: "msg", author: "alice", date: "2026-04-20", repoName: "api" },
    ];
    const result = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "fresh",
      newState: "drifting",
      changeSummary: "API renamed, doc still mentions old name",
      relatedCommits: commits,
    });
    expect(result.created?.changeSummary).toBe("API renamed, doc still mentions old name");
    expect(result.created?.relatedCommits).toEqual(commits);
  });
});
