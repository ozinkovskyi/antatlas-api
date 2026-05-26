import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { maybeCreateProposal, AUTO_CLOSE_REASON } from "../matching/docUpdateProposal.js";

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
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: `user-test-` + RUN_ID },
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

  // Post-Apply alignment fix — the `no_transition` dedup originally suppressed
  // a new proposal whenever the latest closed proposal was at the same drift
  // level, regardless of HOW it closed. That treated `applied` (doc moved
  // forward) identically to `dismissed` (reviewer said no). After this fix
  // the dedup only fires for human-dismissed at the same state; closures
  // that advanced the doc (applied / superseded / auto_closed) allow a fresh
  // proposal to open on the next drift event.
  it("creates a new proposal when latest was APPLIED at the same drift level (doc moved forward, new drift is genuinely new)", async () => {
    const first = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh", newState: "drifting",
    });
    expect(first.reason).toBe("created");
    // Simulate: reviewer approved, write-back ran, doc advanced.
    await prisma.docUpdateProposal.update({
      where: { id: first.created!.id },
      data: {
        status: "applied",
        applyingAt: new Date(),
        appliedAt: new Date(),
      },
    });

    // New commits land → state recomputes to drifting. Pre-fix this returned
    // no_transition. Post-fix it must create a new proposal.
    const second = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh", newState: "drifting",
    });
    expect(second.reason).toBe("created");
    expect(second.created?.triggeringState).toBe("drifting");

    const all = await prisma.docUpdateProposal.findMany({ where: { matchId }, orderBy: { createdAt: "asc" } });
    expect(all).toHaveLength(2);
    expect(all[0]!.status).toBe("applied");
    expect(all[1]!.status).toBe("open");
  });

  it("creates a new proposal when latest was AUTO_CLOSED at the same drift level (doc returned to fresh then drifted again)", async () => {
    const first = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh", newState: "drifting",
    });
    expect(first.reason).toBe("created");
    // P1.4b — fresh transition would auto-close with the AUTO_CLOSE_REASON
    // sentinel. Simulate that closure directly.
    await prisma.docUpdateProposal.update({
      where: { id: first.created!.id },
      data: { status: "dismissed", dismissedReason: AUTO_CLOSE_REASON },
    });

    // Doc drifts again to the same level — auto-closed prior is NOT a
    // human "no", so we surface a new proposal.
    const second = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh", newState: "drifting",
    });
    expect(second.reason).toBe("created");
    expect(second.created?.triggeringState).toBe("drifting");

    const all = await prisma.docUpdateProposal.findMany({ where: { matchId }, orderBy: { createdAt: "asc" } });
    expect(all).toHaveLength(2);
    expect(all[0]!.status).toBe("dismissed");
    expect(all[0]!.dismissedReason).toBe(AUTO_CLOSE_REASON);
    expect(all[1]!.status).toBe("open");
  });

  it("creates a new proposal when latest was SUPERSEDED at the same drift level", async () => {
    const first = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh", newState: "drifting",
    });
    expect(first.reason).toBe("created");
    await prisma.docUpdateProposal.update({
      where: { id: first.created!.id },
      data: { status: "superseded" },
    });

    const second = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh", newState: "drifting",
    });
    expect(second.reason).toBe("created");

    const all = await prisma.docUpdateProposal.findMany({ where: { matchId }, orderBy: { createdAt: "asc" } });
    expect(all).toHaveLength(2);
    expect(all[0]!.status).toBe("superseded");
    expect(all[1]!.status).toBe("open");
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

// F3 (A1) — schema-level contract for the new drafter + apply columns.
// These default values are load-bearing: B1 (drafter) and F2 (write-back)
// rely on null defaults to detect "drafter hasn't run yet" / "approve
// hasn't been clicked yet" without an extra status check. Default-array
// for the ID pointer fields means F3a callers can safely iterate without
// null-guards.
describe("DocUpdateProposal — F3 column defaults (A1)", () => {
  it("created proposal defaults: drafter state null, apply state null, ID arrays empty", async () => {
    const result = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh",
      newState: "stale",
      changeSummary: "test",
    });
    expect(result.reason).toBe("created");
    const row = await prisma.docUpdateProposal.findUniqueOrThrow({
      where: { id: result.created!.id },
    });
    // Drafter state: every field NULL or default-empty until the drafter runs.
    expect(row.draftBody).toBeNull();
    expect(row.draftBodyHash).toBeNull();
    expect(row.draftedAt).toBeNull();
    expect(row.draftModel).toBeNull();
    expect(row.draftError).toBeNull();
    expect(row.draftEventIds).toEqual([]);
    expect(row.draftSignalIds).toEqual([]);
    // Apply state: every field NULL until approve is clicked.
    expect(row.applyingAt).toBeNull();
    expect(row.appliedAt).toBeNull();
    expect(row.confluenceDraftLink).toBeNull();
    expect(row.applyError).toBeNull();
    // Reject state: category null until user rejects with a structured reason.
    expect(row.dismissedCategory).toBeNull();
  });

  it("dismissedCategory round-trips when set; coexists with free-text dismissedReason", async () => {
    // F3 E3 — the API approve handler writes a structured reject category
    // alongside the free-text reason. Reject UX: dropdown + optional note.
    // This test pins the schema-level coexistence; route-level validation
    // (Zod enum of allowed values) lives at C2/E3 time.
    const result = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh",
      newState: "drifting",
    });
    expect(result.reason).toBe("created");

    const updated = await prisma.docUpdateProposal.update({
      where: { id: result.created!.id },
      data: {
        status: "dismissed",
        dismissedCategory: "low-confidence",
        dismissedReason: "Match scored 0.55, want to re-link manually first",
      },
    });
    expect(updated.dismissedCategory).toBe("low-confidence");
    expect(updated.dismissedReason).toContain("0.55");
    expect(updated.status).toBe("dismissed");
  });

  it("draftSignalIds + draftEventIds accept and round-trip non-empty arrays", async () => {
    // B1 will populate these from the proposal's relatedEventIds at draft
    // time. Empty-array default already covered above; here we lock the
    // non-empty write path so a Prisma type-shift can't silently lose data.
    const result = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh",
      newState: "stale",
    });
    expect(result.reason).toBe("created");

    const events = ["evt-aaaa", "evt-bbbb", "evt-cccc"];
    const signals = ["sig-xxxx", "sig-yyyy"];
    const updated = await prisma.docUpdateProposal.update({
      where: { id: result.created!.id },
      data: {
        draftBody: "<p>placeholder</p>",
        draftBodyHash: "deadbeef",
        draftedAt: new Date(),
        draftModel: "claude-sonnet-4-test",
        draftEventIds: events,
        draftSignalIds: signals,
      },
    });
    expect(updated.draftBody).toBe("<p>placeholder</p>");
    expect(updated.draftBodyHash).toBe("deadbeef");
    expect(updated.draftedAt).toBeInstanceOf(Date);
    expect(updated.draftEventIds).toEqual(events);
    expect(updated.draftSignalIds).toEqual(signals);
  });

  it("apply lifecycle round-trip: applyingAt → appliedAt → confluenceDraftLink", async () => {
    // C2 (approve) sets applyingAt + status=applying.
    // F1 (writeback worker) on success sets appliedAt + confluenceDraftLink + status=applied.
    // This test pins the column independence — no DB-level constraint forces
    // any ordering; the WORKER enforces it. So we verify the schema accepts
    // each step without complaint.
    const result = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh",
      newState: "stale",
    });
    expect(result.reason).toBe("created");

    // Step 1: approve flips to applying
    const applying = await prisma.docUpdateProposal.update({
      where: { id: result.created!.id },
      data: { status: "applying", applyingAt: new Date() },
    });
    expect(applying.status).toBe("applying");
    expect(applying.applyingAt).toBeInstanceOf(Date);
    expect(applying.appliedAt).toBeNull();

    // Step 2: writeback success flips to applied
    const applied = await prisma.docUpdateProposal.update({
      where: { id: result.created!.id },
      data: {
        status: "applied",
        appliedAt: new Date(),
        confluenceDraftLink: "https://example.atlassian.net/wiki/spaces/X/pages/123",
      },
    });
    expect(applied.status).toBe("applied");
    expect(applied.appliedAt).toBeInstanceOf(Date);
    expect(applied.confluenceDraftLink).toContain("atlassian.net");
  });

  it("applyError path: status returns to 'open' with the error reason recorded", async () => {
    // F1 — when writeback fails with a recoverable error (e.g. 409 twice or
    // 401), the worker returns the proposal to status=open with applyError
    // set. UI shows the error and offers Retry. This test pins the column
    // shape; the worker logic itself ships in F1.
    const result = await maybeCreateProposal(prisma, {
      orgId, matchId, docSourceId,
      previousState: "fresh",
      newState: "stale",
    });
    const recovered = await prisma.docUpdateProposal.update({
      where: { id: result.created!.id },
      data: {
        status: "open",
        applyingAt: null,
        applyError: "version-conflict",
      },
    });
    expect(recovered.status).toBe("open");
    expect(recovered.applyError).toBe("version-conflict");
    expect(recovered.applyingAt).toBeNull();
  });
});
