// T8 — End-to-end pilot integration test.
//
// Walks the entire pilot user-journey through the SHARED layer:
//   1. A DocSource is ingested (proxy for ingestConfluence).
//   2. Signals are collected and the engine decides → DocCodeMatch.
//   3. Freshness is computed → DocFreshnessState.
//   4. Drift transitions create a DocUpdateProposal.
//   5. A reviewer dismisses the proposal.
//   6. A re-compute at the SAME drift level is a no-op (no spam).
//   7. An escalation (drifting → stale) opens a fresh proposal.
//
// This is the contract the four worker jobs must collectively satisfy. If a
// job refactor breaks the chain, this test fails before the worker tests do.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
import { decide, type EngineSignal } from "../matching/match_decision_engine.js";
import { persistDocFreshness } from "../matching/persistDocFreshness.js";
import { maybeCreateProposal } from "../matching/docUpdateProposal.js";

const prisma = new PrismaClient();
const RUN_ID = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const day = (n: number) => new Date(Date.UTC(2026, 0, n));

let orgId: string;
let repoId: string;

async function persistDecision(args: {
  docSourceId: string;
  signals: ReadonlyArray<EngineSignal>;
}) {
  const { docSourceId, signals } = args;
  const decision = decide(signals);
  return prisma.$transaction(async (tx) => {
    const existing = await tx.docCodeMatch.findFirst({
      where: { orgId, docSourceId },
      select: { id: true, status: true },
    });
    const matchData = {
      orgId,
      docSourceId,
      repoId: decision.primaryRepoId ?? null,
      specId: decision.primarySpecId ?? null,
      status: decision.status,
      score: decision.score,
      docType: (decision.status === "unmapped"
        ? "unmapped"
        : "service") as Prisma.DocCodeMatchUncheckedCreateInput["docType"],
      decidedBy: "system" as const,
      decidedAt: new Date(),
    };
    const match = existing
      ? await tx.docCodeMatch.update({ where: { id: existing.id }, data: matchData })
      : await tx.docCodeMatch.create({ data: matchData });
    return { match, decision };
  });
}

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: `user-test-` + RUN_ID },
  });
  orgId = org.id;
  const repo = await prisma.repository.create({
    data: {
      orgId,
      githubRepoId: BigInt(Math.floor(Math.random() * 2 ** 31)),
      name: `payments-${RUN_ID}`,
      fullName: `acme/payments-${RUN_ID}`,
    },
  });
  repoId = repo.id;
});

afterAll(async () => {
  if (orgId) await prisma.organization.delete({ where: { id: orgId } });
  await prisma.$disconnect();
});

describe("pilot end-to-end — ingest → link → freshness → proposal → review → recompute", () => {
  it("walks a doc through the full lifecycle with correct state at every step", async () => {
    // ── 1. Ingest a doc (DocSource) ──────────────────────────────────
    const docSource = await prisma.docSource.create({
      data: {
        orgId,
        provider: "confluence",
        externalId: `pilot-${RUN_ID}`,
        title: "Payments API",
        url: "https://acme.atlassian.net/payments",
        lastModifiedAt: day(1),
      },
    });

    // ── 2. Collect signals & decide → DocCodeMatch ───────────────────
    const { match, decision } = await persistDecision({
      docSourceId: docSource.id,
      signals: [
        {
          type: "repo_url",
          weight: 1.0,
          repoId,
          value: "github.com/acme/payments",
        },
      ],
    });
    expect(decision.status).toBe("auto_linked");
    expect(match.repoId).toBe(repoId);
    expect(match.status).toBe("auto_linked");

    // ── 3a. Freshness while code hasn't moved → fresh ────────────────
    const freshState = await persistDocFreshness(prisma, {
      orgId,
      docSourceId: docSource.id,
      matchId: match.id,
      matchStatus: match.status,
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(1),
      lastRelevantSpecChangeAt: null,
    });
    expect(freshState?.state).toBe("fresh");

    // No drift → no proposal opened. P1.4b: a fresh-state call now also
    // auto-closes any open proposals; with none to close it returns
    // auto_closed/0 instead of the legacy "no_drift".
    const noDrift = await maybeCreateProposal(prisma, {
      orgId,
      matchId: match.id,
      docSourceId: docSource.id,
      previousState: null,
      newState: "fresh",
    });
    expect(noDrift.reason).toBe("auto_closed");
    expect(noDrift.autoClosedCount).toBe(0);
    expect(noDrift.created).toBeNull();

    // ── 3b. Code moves 5 days ahead → drifting ───────────────────────
    const driftingState = await persistDocFreshness(prisma, {
      orgId,
      docSourceId: docSource.id,
      matchId: match.id,
      matchStatus: match.status,
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(6),
      lastRelevantSpecChangeAt: null,
    });
    expect(driftingState?.state).toBe("drifting");

    // ── 4. First drift transition opens a proposal ───────────────────
    const firstProposal = await maybeCreateProposal(prisma, {
      orgId,
      matchId: match.id,
      docSourceId: docSource.id,
      previousState: "fresh",
      newState: "drifting",
      changeSummary: "Code moved 5 days ahead of doc",
      // S1.2 — relatedEventIds is a pointer array into RepoChangeEvent. In a
      // real flow these would come from DocFreshnessState.evidenceEventIds.
      // For the pilot E2E we don't need to wire actual events; an empty array
      // is the normal "no event evidence" case and exercises the same code path.
      relatedEventIds: [],
    });
    expect(firstProposal.reason).toBe("created");
    expect(firstProposal.created?.triggeringState).toBe("drifting");
    expect(firstProposal.created?.status).toBe("open");

    // ── 5. A re-compute while the proposal is still open is a no-op ──
    const dedupe = await maybeCreateProposal(prisma, {
      orgId,
      matchId: match.id,
      docSourceId: docSource.id,
      previousState: "drifting",
      newState: "drifting",
    });
    expect(dedupe.reason).toBe("already_open");
    expect(dedupe.existing?.id).toBe(firstProposal.created!.id);

    // ── 6. Reviewer dismisses ────────────────────────────────────────
    await prisma.docUpdateProposal.update({
      where: { id: firstProposal.created!.id },
      data: { status: "dismissed", dismissedReason: "noted, will fix in next sprint" },
    });

    // Same drift level after dismissal — reviewer already saw it, do not spam.
    const sameLevel = await maybeCreateProposal(prisma, {
      orgId,
      matchId: match.id,
      docSourceId: docSource.id,
      previousState: "drifting",
      newState: "drifting",
    });
    expect(sameLevel.reason).toBe("no_transition");

    // ── 7. Escalation: code keeps moving, doc still untouched → stale ─
    const staleState = await persistDocFreshness(prisma, {
      orgId,
      docSourceId: docSource.id,
      matchId: match.id,
      matchStatus: match.status,
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(40),
      lastRelevantSpecChangeAt: null,
    });
    expect(staleState?.state).toBe("stale");

    const escalated = await maybeCreateProposal(prisma, {
      orgId,
      matchId: match.id,
      docSourceId: docSource.id,
      previousState: "drifting",
      newState: "stale",
      changeSummary: "Doc is now 39 days behind code",
    });
    expect(escalated.reason).toBe("created");
    expect(escalated.created?.triggeringState).toBe("stale");

    // Final ledger: one dismissed + one open, in chronological order.
    const ledger = await prisma.docUpdateProposal.findMany({
      where: { matchId: match.id },
      orderBy: { createdAt: "asc" },
    });
    expect(ledger).toHaveLength(2);
    expect(ledger[0].status).toBe("dismissed");
    expect(ledger[0].triggeringState).toBe("drifting");
    expect(ledger[1].status).toBe("open");
    expect(ledger[1].triggeringState).toBe("stale");

    // ── 8. Trust gate: rejecting the match must STOP freshness writes ─
    await prisma.docCodeMatch.update({
      where: { id: match.id },
      data: { status: "rejected" },
    });
    const rejectedFreshness = await persistDocFreshness(prisma, {
      orgId,
      docSourceId: docSource.id,
      matchId: match.id,
      matchStatus: "rejected",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(40),
      lastRelevantSpecChangeAt: null,
    });
    expect(rejectedFreshness).toBeNull();

    // B5.3 — the prior freshness row is CLEARED on rejection. Keeping it
    // would leave the dashboard surfacing "stale" for a link the reviewer
    // disowned. The audit log (MatchDecisionLog + DocUpdateProposal) is the
    // historical record; DocFreshnessState reflects current trust only.
    const cleared = await prisma.docFreshnessState.findUnique({
      where: { orgId_docSourceId: { orgId, docSourceId: docSource.id } },
    });
    expect(cleared).toBeNull();
  });

  it("MatchDecisionLog grows by exactly one entry per system re-decide and is suppressed once a human confirms", async () => {
    // Walks the same path as above but through the *real* persistMatchDecision
    // helper, so the MatchDecisionLog audit trail is exercised end-to-end
    // (the inline mirror used in the first test does not touch the log).
    const { persistMatchDecision } = await import("../matching/persistMatchDecision.js");

    const docSource = await prisma.docSource.create({
      data: {
        orgId,
        provider: "confluence",
        externalId: `pilot-log-${RUN_ID}`,
        title: "Payments API (log path)",
        url: "https://acme.atlassian.net/payments-log",
        lastModifiedAt: day(1),
      },
    });

    const strongSignal: EngineSignal = {
      type: "repo_url",
      weight: 1.0,
      repoId,
      value: "github.com/acme/payments",
    };

    // Run #1: first ingest → one auto_linked log entry.
    const r1 = await persistMatchDecision(prisma, {
      orgId,
      docSourceId: docSource.id,
      signals: [strongSignal],
      decision: decide([strongSignal]),
    });
    expect(r1.skipped).toBe(false);

    let logs = await prisma.matchDecisionLog.findMany({ where: { matchId: r1.matchId } });
    expect(logs).toHaveLength(1);
    expect(logs[0]!.previousStatus).toBeNull();
    expect(logs[0]!.newStatus).toBe("auto_linked");
    expect(logs[0]!.decidedBy).toBe("system");

    // Run #2: idempotent re-decide with same signals → second log entry,
    // previousStatus rolls forward to the prior decision.
    const r2 = await persistMatchDecision(prisma, {
      orgId,
      docSourceId: docSource.id,
      signals: [strongSignal],
      decision: decide([strongSignal]),
    });
    expect(r2.skipped).toBe(false);
    logs = await prisma.matchDecisionLog.findMany({
      where: { matchId: r2.matchId },
      orderBy: { decidedAt: "asc" },
    });
    expect(logs).toHaveLength(2);
    expect(logs[1]!.previousStatus).toBe("auto_linked");

    // Human confirms the link.
    await prisma.docCodeMatch.update({
      where: { id: r2.matchId },
      data: { status: "confirmed", decidedBy: "human", decidedAt: new Date() },
    });

    // Run #3: system re-decide while human-confirmed → MUST be skipped, no
    // new log entry, match.status stays confirmed (demotion guard).
    const r3 = await persistMatchDecision(prisma, {
      orgId,
      docSourceId: docSource.id,
      signals: [strongSignal],
      decision: decide([strongSignal]),
    });
    expect(r3.skipped).toBe(true);
    expect(r3.decisionLogId).toBeNull();

    logs = await prisma.matchDecisionLog.findMany({ where: { matchId: r3.matchId } });
    expect(logs).toHaveLength(2); // still 2 — no new system entry was appended
    const stillConfirmed = await prisma.docCodeMatch.findUnique({ where: { id: r3.matchId } });
    expect(stillConfirmed!.status).toBe("confirmed");
  });
});
