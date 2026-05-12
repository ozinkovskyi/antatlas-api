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

  it("auto-closes (P1.4b) when newState is fresh — no proposals to close, count=0", async () => {
    const result = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "drifting",
      newState: "fresh",
    });
    expect(result.reason).toBe("auto_closed");
    expect(result.autoClosedCount).toBe(0);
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

  it("escalation while open: drifting (open) → stale recompute → already_open (single proposal, not two)", async () => {
    // Open proposal dominates over level transition. Pilot dedupe rule: as long
    // as the reviewer hasn't acted, escalation is informational on the EXISTING
    // proposal (the freshness state row tracks the current level), not a new row.
    const first = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "fresh",
      newState: "drifting",
    });
    expect(first.reason).toBe("created");

    const escalation = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "drifting",
      newState: "stale",
    });
    expect(escalation.reason).toBe("already_open");
    expect(escalation.existing?.id).toBe(first.created?.id);

    const all = await prisma.docUpdateProposal.findMany({ where: { matchId } });
    expect(all).toHaveLength(1);
    // Original proposal's triggeringState is unchanged — it captures the level
    // that triggered the FIRST surfacing, not the current level.
    expect(all[0]!.triggeringState).toBe("drifting");
  });

  it("de-escalation while open: stale (open) → drifting recompute → already_open", async () => {
    const first = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: null,
      newState: "stale",
    });
    expect(first.reason).toBe("created");

    const repeat = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "stale",
      newState: "drifting",
    });
    expect(repeat.reason).toBe("already_open");

    const all = await prisma.docUpdateProposal.findMany({ where: { matchId } });
    expect(all).toHaveLength(1);
  });

  it("full lifecycle: drifting → dismissed → stale → fresh → drifting (P1.3)", async () => {
    // The realistic pilot flow:
    //   1. Doc drifts. Proposal P1 opens.
    //   2. Reviewer dismisses ("not worth fixing yet").
    //   3. Code keeps churning — doc escalates to stale. Latest is P1 dismissed
    //      at drifting; new level differs → P2 opens at stale.
    //   4. Doc gets updated, freshness flips to fresh. computeFreshness STILL
    //      calls maybeCreateProposal but with newState=fresh → no_drift, no-op.
    //   5. Code churns again, doc drifts back to drifting. Latest is P2 (open
    //      at stale) → already_open. Reviewer sees P2, not a new P3.
    const p1 = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh", newState: "drifting",
    });
    expect(p1.reason).toBe("created");

    await prisma.docUpdateProposal.update({
      where: { id: p1.created!.id },
      data: { status: "dismissed", dismissedReason: "not yet" },
    });

    const p2 = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "drifting", newState: "stale",
    });
    expect(p2.reason).toBe("created");
    expect(p2.created?.triggeringState).toBe("stale");

    // P1.4b — fresh transition auto-closes the open proposal (was "no_drift" pre-P1.4b).
    const freshAutoClose = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "stale", newState: "fresh",
    });
    expect(freshAutoClose.reason).toBe("auto_closed");
    expect(freshAutoClose.autoClosedCount).toBe(1);

    // After auto-close p2 is dismissed; a fresh drift opens a new proposal
    // (latest closed was at "stale", new state is "drifting" → no_transition
    //  guard does NOT match, so we open a new "drifting" proposal).
    const reDrift = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh", newState: "drifting",
    });
    expect(reDrift.reason).toBe("created");
    expect(reDrift.created?.triggeringState).toBe("drifting");

    const all = await prisma.docUpdateProposal.findMany({
      where: { matchId },
      orderBy: { createdAt: "asc" },
    });
    // P1.4b lifecycle:
    //   1. drifting proposal → dismissed by reviewer
    //   2. stale proposal → opened, then auto-closed on fresh transition
    //   3. drifting proposal → newly opened on re-drift
    expect(all).toHaveLength(3);
    expect(all[0]!.status).toBe("dismissed");
    expect(all[0]!.triggeringState).toBe("drifting");
    expect(all[1]!.status).toBe("dismissed");
    expect(all[1]!.triggeringState).toBe("stale");
    expect(all[2]!.status).toBe("open");
    expect(all[2]!.triggeringState).toBe("drifting");
  });

  it("dismissed at drifting + brief fresh dip + drifts again → no_transition (don't re-surface what was already dismissed at this level)", async () => {
    // Variant of the dedupe rule: even with a 'fresh' interlude, if the latest
    // closed proposal was at the same drift level the reviewer is now seeing,
    // we trust their dismissal. Pinning this prevents a regression where the
    // dedupe key becomes 'previousState' (which would re-open).
    const p1 = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh", newState: "drifting",
    });
    await prisma.docUpdateProposal.update({
      where: { id: p1.created!.id },
      data: { status: "dismissed", dismissedReason: "no" },
    });

    // freshness recovers briefly — no_drift call short-circuits
    await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "drifting", newState: "fresh",
    });

    // Drifts back to the same level — reviewer already said "no" at this level.
    const reDrift = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh", newState: "drifting",
    });
    expect(reDrift.reason).toBe("no_transition");

    const all = await prisma.docUpdateProposal.findMany({ where: { matchId } });
    expect(all).toHaveLength(1); // still just the dismissed one
  });

  // S1.2 — relatedCommits JSON snapshot replaced by relatedEventIds pointer
  // array. The proposal carries references; UI joins to RepoChangeEvent for
  // display data, ensuring one source of truth.
  it("persists changeSummary and relatedEventIds as provenance pointers", async () => {
    const eventIds = ["evt-abc1234", "evt-def5678"];
    const result = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "fresh",
      newState: "drifting",
      changeSummary: "API renamed, doc still mentions old name",
      relatedEventIds: eventIds,
    });
    expect(result.created?.changeSummary).toBe("API renamed, doc still mentions old name");
    expect(result.created?.relatedEventIds).toEqual(eventIds);
  });

  it("defaults relatedEventIds to [] when caller omits the field", async () => {
    const result = await maybeCreateProposal(prisma, {
      orgId,
      matchId,
      docSourceId,
      previousState: "fresh",
      newState: "drifting",
      changeSummary: null,
    });
    expect(result.created?.relatedEventIds).toEqual([]);
  });

  // B5.2 — defence-in-depth trust gate. Even if a caller bypasses the
  // computeFreshness guard (or a race rejects the match between freshness
  // computation and proposal creation), maybeCreateProposal must not surface
  // drift on a non-trusted match.
  describe("B5.2 — trust gate at proposal entry", () => {
    async function setMatchStatus(status: "needs_review" | "rejected" | "deferred" | "unmapped" | "auto_linked") {
      await prisma.docCodeMatch.update({ where: { id: matchId }, data: { status } });
    }

    it("returns 'untrusted' when the match is needs_review and creates no row", async () => {
      await setMatchStatus("needs_review");
      const result = await maybeCreateProposal(prisma, {
        orgId, matchId, docSourceId,
        previousState: "fresh", newState: "drifting",
      });
      expect(result.reason).toBe("untrusted");
      expect(result.created).toBeNull();
      const rows = await prisma.docUpdateProposal.findMany({ where: { matchId } });
      expect(rows).toHaveLength(0);
    });

    it("returns 'untrusted' when the match is rejected", async () => {
      await setMatchStatus("rejected");
      const result = await maybeCreateProposal(prisma, {
        orgId, matchId, docSourceId,
        previousState: "fresh", newState: "stale",
      });
      expect(result.reason).toBe("untrusted");
    });

    it("returns 'untrusted' when the match is deferred", async () => {
      await setMatchStatus("deferred");
      const result = await maybeCreateProposal(prisma, {
        orgId, matchId, docSourceId,
        previousState: "fresh", newState: "drifting",
      });
      expect(result.reason).toBe("untrusted");
    });

    it("returns 'untrusted' when the match is unmapped (no target at all)", async () => {
      await setMatchStatus("unmapped");
      const result = await maybeCreateProposal(prisma, {
        orgId, matchId, docSourceId,
        previousState: "fresh", newState: "drifting",
      });
      expect(result.reason).toBe("untrusted");
    });

    it("trust check fires BEFORE drift check — untrusted + no-drift state still reports untrusted", async () => {
      // Order matters for diagnostics: a caller passing a non-drift state on
      // an untrusted match should learn about the trust violation, not be
      // told 'no_drift'. The trust gate is the more fundamental contract.
      await setMatchStatus("rejected");
      const result = await maybeCreateProposal(prisma, {
        orgId, matchId, docSourceId,
        previousState: "fresh", newState: "fresh",
      });
      expect(result.reason).toBe("untrusted");
    });

    it("returns 'untrusted' when the match has been deleted (race window)", async () => {
      await prisma.docUpdateProposal.deleteMany({ where: { matchId } });
      await prisma.docCodeMatch.delete({ where: { id: matchId } });
      const result = await maybeCreateProposal(prisma, {
        orgId, matchId, docSourceId,
        previousState: "fresh", newState: "drifting",
      });
      expect(result.reason).toBe("untrusted");
    });
  });
});
