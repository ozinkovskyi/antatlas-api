import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient, type FreshnessState, type MatchStatus } from "@prisma/client";
import { persistDocFreshnessFromDecision } from "../matching/persistDocFreshness.js";
import type { DecideFreshnessResult } from "../matching/decideFreshnessFromEvents.js";

// S2.1 — persistDocFreshnessFromDecision must write a DocFreshnessStateTransition
// row whenever the persisted state differs from the previous row's state, and
// MUST NOT write a transition row on idempotent re-runs (same state). The read
// of the previous state, the upsert, and the optional transition write all run
// inside one transaction so a downstream failure rolls back the audit log too.

const prisma = new PrismaClient();
const RUN_ID = `tx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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

function decision(opts: Partial<DecideFreshnessResult> & { state: FreshnessState }): DecideFreshnessResult {
  return {
    state: opts.state,
    reason: opts.reason ?? `state=${opts.state}`,
    shouldPersist: opts.shouldPersist ?? true,
    daysBehind: opts.daysBehind ?? 0,
    lastRelevantRepoChangeAt: opts.lastRelevantRepoChangeAt ?? null,
    lastRelevantSpecChangeAt: opts.lastRelevantSpecChangeAt ?? null,
    lastDocUpdateAt: opts.lastDocUpdateAt ?? null,
    evidenceEventIds: opts.evidenceEventIds ?? [],
    evidenceSignalIds: opts.evidenceSignalIds ?? [],
  };
}

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: `user-test-` + RUN_ID },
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
  await prisma.docFreshnessStateTransition.deleteMany({ where: { orgId } });
  await prisma.docFreshnessState.deleteMany({ where: { orgId } });
  await prisma.docCodeMatch.deleteMany({ where: { orgId } });
});

describe("persistDocFreshnessFromDecision — transition writes (S2.1)", () => {
  it("first-ever write: emits one transition row with fromState=null", async () => {
    const matchId = await makeMatch("confirmed");
    const row = await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({
        state: "drifting",
        lastRelevantRepoChangeAt: day(20),
        lastDocUpdateAt: day(10),
      }),
    });
    expect(row!.state).toBe("drifting");

    const transitions = await prisma.docFreshnessStateTransition.findMany({
      where: { orgId, docSourceId },
    });
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({
      fromState: null,
      toState: "drifting",
      triggerEventId: null,
      triggerSignalId: null,
    });
  });

  it("state change drifting → stale: emits one new transition row", async () => {
    const matchId = await makeMatch("confirmed");
    await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({ state: "drifting" }),
    });
    await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({ state: "stale" }),
    });

    const transitions = await prisma.docFreshnessStateTransition.findMany({
      where: { orgId, docSourceId },
      orderBy: { transitionedAt: "asc" },
    });
    expect(transitions.map((t) => ({ from: t.fromState, to: t.toState }))).toEqual([
      { from: null, to: "drifting" },
      { from: "drifting", to: "stale" },
    ]);
  });

  it("idempotent re-run (same state): NO new transition row", async () => {
    const matchId = await makeMatch("confirmed");
    await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({ state: "drifting" }),
    });
    // Re-run with the exact same state. computeFreshness can fire this on every
    // tick when nothing material changes; we must not pollute the audit log.
    await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({ state: "drifting" }),
    });
    await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({ state: "drifting" }),
    });

    const transitions = await prisma.docFreshnessStateTransition.findMany({
      where: { orgId, docSourceId },
    });
    expect(transitions).toHaveLength(1);
    expect(transitions[0]!.toState).toBe("drifting");
  });

  it("captures triggerEventId + triggerSignalId from the top-weight evidence", async () => {
    const matchId = await makeMatch("confirmed");
    await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({
        state: "stale",
        evidenceEventIds: ["evt-1", "evt-2"],
        evidenceSignalIds: ["sig-1", "sig-2", "sig-3"],
      }),
    });

    const transition = await prisma.docFreshnessStateTransition.findFirst({
      where: { orgId, docSourceId },
    });
    // First element of each list is the top-weight evidence by convention.
    expect(transition?.triggerEventId).toBe("evt-1");
    expect(transition?.triggerSignalId).toBe("sig-1");
  });

  it("doc-edit unsticks staleness (drifting → fresh): transition row written", async () => {
    const matchId = await makeMatch("confirmed");
    await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({ state: "drifting" }),
    });
    await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({ state: "fresh" }),
    });

    const transitions = await prisma.docFreshnessStateTransition.findMany({
      where: { orgId, docSourceId },
      orderBy: { transitionedAt: "asc" },
    });
    expect(transitions.map((t) => t.toState)).toEqual(["drifting", "fresh"]);
  });

  it("shouldPersist=false (e.g. match rejected): no upsert, no transition row", async () => {
    const matchId = await makeMatch("confirmed");
    // Seed a prior state so we can prove deleteMany doesn't add a transition.
    await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({ state: "drifting" }),
    });
    const baselineTransitions = await prisma.docFreshnessStateTransition.count({
      where: { orgId, docSourceId },
    });
    expect(baselineTransitions).toBe(1);

    // Now an untrusted-status decision arrives — the row is deleted.
    const result = await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({ state: "fresh", shouldPersist: false }),
    });
    expect(result).toBeNull();

    // Transition log isn't appended by a delete — this is by design. A future
    // surface could choose to record "evicted" as a state, but for now the
    // dashboard treats an absent DocFreshnessState as "not tracked", not
    // "transitioned to fresh".
    const after = await prisma.docFreshnessStateTransition.count({
      where: { orgId, docSourceId },
    });
    expect(after).toBe(baselineTransitions);
  });

  it("when called inside a $transaction, transition is rolled back if the outer transaction throws", async () => {
    const matchId = await makeMatch("confirmed");

    // First, prove a clean prior state.
    await persistDocFreshnessFromDecision(prisma, {
      orgId, docSourceId, matchId,
      decision: decision({ state: "drifting" }),
    });
    const before = await prisma.docFreshnessStateTransition.count({
      where: { orgId, docSourceId },
    });
    expect(before).toBe(1);

    // Now run inside a transaction that throws after the persist call. Both
    // the upsert AND the transition row should be rolled back atomically.
    await expect(
      prisma.$transaction(async (tx) => {
        await persistDocFreshnessFromDecision(tx, {
          orgId, docSourceId, matchId,
          decision: decision({ state: "stale" }),
        });
        throw new Error("simulated downstream failure");
      }),
    ).rejects.toThrow("simulated downstream failure");

    // State and transition log both untouched after rollback.
    const state = await prisma.docFreshnessState.findUnique({
      where: { orgId_docSourceId: { orgId, docSourceId } },
    });
    expect(state?.state).toBe("drifting");
    const after = await prisma.docFreshnessStateTransition.count({
      where: { orgId, docSourceId },
    });
    expect(after).toBe(before);
  });
});
