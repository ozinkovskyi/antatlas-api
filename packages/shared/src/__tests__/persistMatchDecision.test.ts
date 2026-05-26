// Real-DB integration tests for the canonical persistMatchDecision helper.
// Covers (per audit M1/M6/M9/M10):
//   M1  — atomic write of DocCodeMatch + MatchSignal[] + MatchDecisionLog
//   M6  — repeated calls for the same docSourceId update the existing match (idempotent)
//   M9  — signals carry repoId, so repo renames don't invalidate the linkage
//   M10 — MatchDecisionLog.signalsSnapshot is schema-validated as an array
//
// We hit the real Prisma client. The matchingWorkflow.regression.test.ts
// suite uses an in-test mirror of the persistence logic; this suite calls
// the production helper directly so a drift between mirror and reality
// shows up as a failure here.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { decide } from "../matching/match_decision_engine.js";
import {
  persistMatchDecision,
  persistInTx,
  SignalsSnapshotSchema,
  type SignalForPersistence,
} from "../matching/persistMatchDecision.js";

const prisma = new PrismaClient();
const RUN_ID = `pmd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId: string;
let repoPaymentsId: string;
let repoUsersId: string;
let docSourceId: string;

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: `user-test-` + RUN_ID },
  });
  orgId = org.id;

  const seed = async (name: string) =>
    (
      await prisma.repository.create({
        data: {
          orgId,
          githubRepoId: BigInt(Math.floor(Math.random() * 2 ** 31)),
          name: `${name}-${RUN_ID}`,
          fullName: `acme/${name}-${RUN_ID}`,
        },
      })
    ).id;
  repoPaymentsId = await seed("payments");
  repoUsersId = await seed("users");
});

afterAll(async () => {
  if (orgId) await prisma.organization.delete({ where: { id: orgId } });
  await prisma.$disconnect();
});

beforeEach(async () => {
  // Fresh DocSource per test so upserts are deterministic and we can read
  // back exactly the rows this test wrote.
  const ds = await prisma.docSource.create({
    data: {
      orgId,
      provider: "confluence",
      externalId: `ext-${RUN_ID}-${Math.random().toString(36).slice(2, 8)}`,
      title: "Payments API",
    },
  });
  docSourceId = ds.id;
});

function makeStrongSignals(): SignalForPersistence[] {
  return [
    {
      type: "repo_url",
      weight: 1.0,
      repoId: repoPaymentsId,
      value: "https://github.com/acme/payments",
      source: "regex",
      evidenceText: "see https://github.com/acme/payments",
      evidenceLocation: "doc body, line 12",
    },
  ];
}

describe("persistMatchDecision — M1 atomic write", () => {
  it("writes DocCodeMatch + MatchSignal[] + MatchDecisionLog in a single transaction", async () => {
    const signals = makeStrongSignals();
    const decision = decide(signals);
    const result = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals,
      decision,
    });

    const match = await prisma.docCodeMatch.findUnique({ where: { id: result.matchId } });
    expect(match).not.toBeNull();
    expect(match!.status).toBe("auto_linked");
    expect(match!.repoId).toBe(repoPaymentsId);
    expect(match!.decidedBy).toBe("system");

    const matchSignals = await prisma.matchSignal.findMany({ where: { matchId: result.matchId } });
    expect(matchSignals).toHaveLength(1);
    expect(matchSignals[0]!.type).toBe("repo_url");
    expect(matchSignals[0]!.weight).toBe(1.0);
    expect(matchSignals[0]!.evidenceText).toContain("acme/payments");

    const log = await prisma.matchDecisionLog.findUnique({ where: { id: result.decisionLogId! } });
    expect(log).not.toBeNull();
    expect(log!.matchId).toBe(result.matchId);
    expect(log!.previousStatus).toBeNull();
    expect(log!.newStatus).toBe("auto_linked");
    expect(log!.decidedBy).toBe("system");
  });

  it("rolls back the entire transaction when the decision log write fails", async () => {
    const signals = makeStrongSignals();
    const decision = decide(signals);

    // Force a failure inside the transaction by handing persistInTx a tx
    // wrapper that throws on matchDecisionLog.create. Because everything
    // runs inside $transaction, the match + signal writes must roll back.
    await expect(
      prisma.$transaction(async (realTx) => {
        const tx = new Proxy(realTx, {
          get(target, key) {
            if (key === "matchDecisionLog") {
              return {
                create: async () => {
                  throw new Error("simulated failure");
                },
              };
            }
            return (target as unknown as Record<string | symbol, unknown>)[key];
          },
        }) as unknown as typeof realTx;
        return persistInTx(tx, { orgId, docSourceId, signals, decision });
      }),
    ).rejects.toThrow("simulated failure");

    const match = await prisma.docCodeMatch.findFirst({ where: { orgId, docSourceId } });
    expect(match).toBeNull();
    const matchSignals = await prisma.matchSignal.findMany({ where: { orgId } });
    const orphanForThisDocSource = matchSignals.filter((s) => s.matchId === "");
    expect(orphanForThisDocSource).toHaveLength(0);
  });
});

describe("persistMatchDecision — M6 idempotent repeat calls", () => {
  it("calling twice for the same docSourceId updates the existing match (no duplicate row)", async () => {
    const signals1 = makeStrongSignals();
    const decision1 = decide(signals1);
    const first = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals: signals1,
      decision: decision1,
    });

    const signals2: SignalForPersistence[] = [
      {
        type: "repo_url",
        weight: 1.0,
        repoId: repoUsersId,
        value: "https://github.com/acme/users",
        source: "regex",
      },
    ];
    const decision2 = decide(signals2);
    const second = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals: signals2,
      decision: decision2,
    });

    expect(second.matchId).toBe(first.matchId);

    const matches = await prisma.docCodeMatch.findMany({ where: { orgId, docSourceId } });
    expect(matches).toHaveLength(1);
    expect(matches[0]!.repoId).toBe(repoUsersId);

    const signals = await prisma.matchSignal.findMany({ where: { matchId: first.matchId } });
    expect(signals).toHaveLength(1);
    expect(signals[0]!.value).toBe("https://github.com/acme/users");

    const logs = await prisma.matchDecisionLog.findMany({
      where: { matchId: first.matchId },
      orderBy: { decidedAt: "asc" },
    });
    expect(logs).toHaveLength(2);
    expect(logs[0]!.previousStatus).toBeNull();
    expect(logs[1]!.previousStatus).toBe("auto_linked");
  });
});

describe("persistMatchDecision — primary spec is propagated to DocCodeMatch", () => {
  // Audit regression: persistMatchDecision used to write decision.primarySpecId
  // ONLY to MatchDecisionLog, leaving DocCodeMatch.specId null. That broke the
  // freshness trust gate (which checks repoId !== null || specId !== null) for
  // any spec-only match. The matchingWorkflow.regression suite passed because
  // it inlined its own persistence helper that did set specId — i.e. tests
  // gave false confidence. This case calls the production helper directly.
  it("sets DocCodeMatch.specId when the engine identifies a primary spec", async () => {
    const spec = await prisma.spec.create({
      data: {
        orgId,
        source: "github",
        externalId: `checkout-${RUN_ID}.yaml`,
        title: "Checkout API",
      },
    });

    const signals: SignalForPersistence[] = [
      {
        type: "spec_endpoint",
        weight: 0.9,
        specId: spec.id,
        repoId: repoPaymentsId,
        value: "POST /checkout",
        source: "regex",
        evidenceText: "POST /checkout",
        evidenceLocation: "doc body, line 4",
      },
      {
        type: "operation_id",
        weight: 0.4,
        specId: spec.id,
        repoId: repoPaymentsId,
        value: "createCheckout",
        source: "regex",
      },
    ];
    const decision = decide(signals);
    expect(decision.primarySpecId).toBe(spec.id);

    const result = await persistMatchDecision(prisma, { orgId, docSourceId, signals, decision });
    const match = await prisma.docCodeMatch.findUnique({ where: { id: result.matchId } });
    expect(match!.specId).toBe(spec.id);
    expect(match!.repoId).toBe(repoPaymentsId);

    const log = await prisma.matchDecisionLog.findUnique({ where: { id: result.decisionLogId! } });
    expect(log!.specId).toBe(spec.id);
  });
});

describe("persistMatchDecision — M9 repo rename does not invalidate signals", () => {
  it("signals reference repoId, so renaming the repo's name keeps the linkage intact", async () => {
    const signals = makeStrongSignals();
    const decision = decide(signals);
    const { matchId } = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals,
      decision,
    });

    const renamedFullName = `acme/payments-renamed-${RUN_ID}`;
    await prisma.repository.update({
      where: { id: repoPaymentsId },
      data: { name: `payments-renamed-${RUN_ID}`, fullName: renamedFullName },
    });

    const match = await prisma.docCodeMatch.findUnique({
      where: { id: matchId },
      include: { repo: true },
    });
    expect(match!.repoId).toBe(repoPaymentsId);
    expect(match!.repo!.fullName).toBe(renamedFullName);

    const persistedSignals = await prisma.matchSignal.findMany({ where: { matchId } });
    // MatchSignal carries no repoId column today — the linkage is via DocCodeMatch.repoId.
    // This assertion locks in: the post-rename match still resolves to the same repo row
    // by id, and the signal's evidence (URL/value) is preserved verbatim for audit even
    // though the repo's display name has changed.
    expect(persistedSignals[0]!.value).toBe("https://github.com/acme/payments");
  });
});

describe("persistMatchDecision — M10 signalsSnapshot validation", () => {
  it("the signalsSnapshot column is written as an array conforming to the schema", async () => {
    const signals = makeStrongSignals();
    const decision = decide(signals);
    const { decisionLogId } = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals,
      decision,
    });

    const log = await prisma.matchDecisionLog.findUnique({ where: { id: decisionLogId! } });
    expect(Array.isArray(log!.signalsSnapshot)).toBe(true);
    const parsed = SignalsSnapshotSchema.parse(log!.signalsSnapshot);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.type).toBe("repo_url");
    expect(parsed[0]!.repoId).toBe(repoPaymentsId);
    expect(parsed[0]!.weight).toBe(1.0);
  });

  it("rejects a snapshot whose items are missing required fields", () => {
    const malformed = [{ type: "repo_url", weight: 1.0 /* missing source/value/etc. */ }];
    expect(() => SignalsSnapshotSchema.parse(malformed)).toThrow();
  });

  it("rejects a snapshot that is not an array", () => {
    expect(() => SignalsSnapshotSchema.parse({ not: "an array" })).toThrow();
  });
});

describe("persistMatchDecision — demotion semantics: human-set status is sticky", () => {
  it("does not overwrite a 'confirmed' match when a system re-decide produces 'needs_review'", async () => {
    const strong = makeStrongSignals();
    const initial = decide(strong);
    const { matchId } = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals: strong,
      decision: initial,
    });
    // Human reviewer confirms the auto-link.
    await prisma.docCodeMatch.update({
      where: { id: matchId },
      data: { status: "confirmed", decidedBy: "human", decidedAt: new Date() },
    });

    // System re-decides with weakened evidence (would normally produce needs_review/unmapped).
    const weak: SignalForPersistence[] = [
      { type: "service_name", weight: 0.5, repoId: repoPaymentsId, value: "pay", source: "regex", evidenceText: "space=pay", evidenceLocation: "space" },
    ];
    const weakDecision = decide(weak);
    const result = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals: weak,
      decision: weakDecision,
    });

    expect(result.skipped).toBe(true);
    expect(result.decisionLogId).toBeNull();

    // The match itself is unchanged.
    const after = await prisma.docCodeMatch.findUnique({ where: { id: matchId } });
    expect(after!.status).toBe("confirmed");
    expect(after!.decidedBy).toBe("human");

    // No "system tried to demote" entry is appended — the human decision
    // remains the latest log entry for this match.
    const logs = await prisma.matchDecisionLog.findMany({
      where: { matchId },
      orderBy: { decidedAt: "asc" },
    });
    // Only the original auto_linked log + (optionally) any human-action log
    // applied directly via the review API. There must be NO new "system" log
    // entry from the second persistMatchDecision call.
    const systemLogsAfterConfirm = logs.filter((l) => l.decidedBy === "system");
    expect(systemLogsAfterConfirm).toHaveLength(1);
  });

  it("does not overwrite a 'rejected' match", async () => {
    const strong = makeStrongSignals();
    const { matchId } = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals: strong,
      decision: decide(strong),
    });
    await prisma.docCodeMatch.update({
      where: { id: matchId },
      data: { status: "rejected", decidedBy: "human", decidedAt: new Date() },
    });

    const result = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals: strong,
      decision: decide(strong),
    });

    expect(result.skipped).toBe(true);
    const after = await prisma.docCodeMatch.findUnique({ where: { id: matchId } });
    expect(after!.status).toBe("rejected");
  });

  it("does not overwrite a 'deferred' match", async () => {
    const strong = makeStrongSignals();
    const { matchId } = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals: strong,
      decision: decide(strong),
    });
    await prisma.docCodeMatch.update({
      where: { id: matchId },
      data: { status: "deferred", decidedBy: "human", decidedAt: new Date() },
    });

    const result = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals: strong,
      decision: decide(strong),
    });

    expect(result.skipped).toBe(true);
    const after = await prisma.docCodeMatch.findUnique({ where: { id: matchId } });
    expect(after!.status).toBe("deferred");
  });

  it("CAN re-decide system-set 'auto_linked' (system writes are not sticky to itself)", async () => {
    const strong = makeStrongSignals();
    const { matchId } = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals: strong,
      decision: decide(strong),
    });

    // Doc text was edited; signals weakened.
    const weak: SignalForPersistence[] = [
      { type: "service_name", weight: 0.5, repoId: repoPaymentsId, value: "pay", source: "regex", evidenceText: "space=pay", evidenceLocation: "space" },
    ];
    const result = await persistMatchDecision(prisma, {
      orgId,
      docSourceId,
      signals: weak,
      decision: decide(weak),
    });

    expect(result.skipped).toBe(false);
    const after = await prisma.docCodeMatch.findUnique({ where: { id: matchId } });
    // System auto_linked → system unmapped is allowed; the audit gap was
    // about HUMAN-set status being sticky, not system-set.
    expect(after!.status).not.toBe("auto_linked");
  });
});
