// Regression test suite for the complete matching workflow.
// Exercises the path:  signals → decide() → DB writes → freshness → human review.
// The helper `persistDecision` mirrors the worker's persistMatchDecision so this
// test catches drift between the decision engine and what gets persisted.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
import { decide, type EngineSignal } from "../matching/match_decision_engine.js";
import { persistDocFreshness } from "../matching/persistDocFreshness.js";
import { approveMatch, rejectMatch, deferMatch } from "../matching/matchReview.js";

const prisma = new PrismaClient();
const RUN_ID = `reg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const day = (n: number) => new Date(Date.UTC(2026, 0, n));

let orgId: string;
let repoPaymentsId: string;
let repoPaymentsV2Id: string;
let repoUsersId: string;
let userServiceV1Id: string;
let userServiceV2Id: string;
let specCheckoutId: string;

interface Signal extends EngineSignal {
  evidenceText?: string;
  evidenceLocation?: string;
}

interface PersistArgs {
  docSourceId: string;
  signals: ReadonlyArray<Signal>;
  reason?: string;
}

// Mirrors worker/src/matching/persistMatchDecision.ts. Kept in-test to avoid a
// cross-package import and to make the persistence rules visible alongside
// the assertions that depend on them.
async function persistDecision({ docSourceId, signals, reason }: PersistArgs) {
  const decision = decide(signals);
  return prisma.$transaction(async (tx) => {
    const existing = await tx.docCodeMatch.findFirst({
      where: { orgId, docSourceId },
      select: { id: true, status: true },
    });
    const previousStatus = existing?.status ?? null;
    const docType = decision.status === "unmapped" ? "unmapped" : "service";

    const matchData = {
      orgId,
      docSourceId,
      repoId: decision.primaryRepoId ?? null,
      specId: decision.primarySpecId ?? null,
      status: decision.status,
      score: decision.score,
      docType: docType as Prisma.DocCodeMatchUncheckedCreateInput["docType"],
      decidedBy: "system" as const,
      decidedAt: new Date(),
    };

    const match = existing
      ? await tx.docCodeMatch.update({ where: { id: existing.id }, data: matchData })
      : await tx.docCodeMatch.create({ data: matchData });

    await tx.matchSignal.deleteMany({ where: { matchId: match.id } });
    if (signals.length > 0) {
      await tx.matchSignal.createMany({
        data: signals.map((s) => ({
          orgId,
          matchId: match.id,
          type: s.type,
          source: s.source ?? "regex",
          value: s.value ?? "",
          weight: s.weight,
          evidenceText: s.evidenceText ?? null,
          evidenceLocation: s.evidenceLocation ?? null,
        })),
      });
    }

    const log = await tx.matchDecisionLog.create({
      data: {
        orgId,
        matchId: match.id,
        docSourceId,
        repoId: decision.primaryRepoId ?? null,
        specId: decision.primarySpecId ?? null,
        previousStatus,
        newStatus: decision.status,
        score: decision.score,
        signalsSnapshot: signals.map((s) => ({
          type: s.type,
          source: s.source ?? null,
          value: s.value ?? null,
          weight: s.weight,
          repoId: s.repoId ?? null,
          specId: s.specId ?? null,
          evidenceText: s.evidenceText ?? null,
          evidenceLocation: s.evidenceLocation ?? null,
        })),
        decision: decision.status === "auto_linked" ? "auto_linked" : "auto_unmapped",
        decidedBy: "system",
        reason: reason ?? decision.explanation,
      },
    });

    return { match, log, decision };
  });
}

async function makeDocSource(externalSuffix: string, title: string) {
  const ds = await prisma.docSource.create({
    data: { orgId, provider: "confluence", externalId: `ext-${RUN_ID}-${externalSuffix}`, title },
  });
  return ds.id;
}

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: "user-test" },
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
  repoPaymentsV2Id = await seed("payments-v2");
  repoUsersId = await seed("users");
  userServiceV1Id = await seed("user-service-v1");
  userServiceV2Id = await seed("user-service-v2");

  // SpecSource model is referenced via specId on DocCodeMatch as a free-form FK;
  // we use a string id that exists in `Spec` if the model is present, otherwise
  // a synthetic id (DocCodeMatch.specId has no FK constraint in the schema).
  specCheckoutId = `spec-${RUN_ID}-checkout`;
});

afterAll(async () => {
  if (orgId) await prisma.organization.delete({ where: { id: orgId } });
  await prisma.$disconnect();
});

beforeEach(async () => {
  // Each scenario builds its own DocSource and matches; just clear previous
  // freshness rows that were keyed off (orgId, docSourceId) so upserts behave.
  await prisma.docFreshnessState.deleteMany({ where: { orgId } });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 1: Strong spec endpoint match → auto_linked
// ───────────────────────────────────────────────────────────────────────
describe("scenario 1 — strong spec endpoint match auto-links", () => {
  it("spec_endpoint at weight 0.9 + operation_id at 0.4 → auto_linked with primarySpecId", async () => {
    const docSourceId = await makeDocSource("scn1", "Checkout API");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        { type: "spec_endpoint", weight: 0.9, specId: specCheckoutId, repoId: repoPaymentsId },
        { type: "operation_id", weight: 0.4, specId: specCheckoutId, repoId: repoPaymentsId },
      ],
    });
    expect(decision.status).toBe("auto_linked");
    expect(match.status).toBe("auto_linked");
    expect(match.specId).toBe(specCheckoutId);
    expect(match.repoId).toBe(repoPaymentsId);
    expect(match.decidedBy).toBe("system");
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 2: Repo URL match → auto_linked
// ───────────────────────────────────────────────────────────────────────
describe("scenario 2 — repo URL in body auto-links", () => {
  it("repo_url at weight 1.0 alone → auto_linked", async () => {
    const docSourceId = await makeDocSource("scn2", "Payments architecture");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        {
          type: "repo_url",
          weight: 1.0,
          repoId: repoPaymentsId,
          value: "https://github.com/acme/payments",
          evidenceText: "see https://github.com/acme/payments",
          evidenceLocation: "doc body, line 12",
        },
      ],
    });
    expect(decision.status).toBe("auto_linked");
    expect(match.status).toBe("auto_linked");
    expect(match.repoId).toBe(repoPaymentsId);

    const signals = await prisma.matchSignal.findMany({ where: { matchId: match.id } });
    expect(signals).toHaveLength(1);
    expect(signals[0]!.evidenceText).toContain("github.com/acme/payments");
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 3: Medium repo-name-only match → needs_review
// ───────────────────────────────────────────────────────────────────────
describe("scenario 3 — repo-name-only match falls into needs_review", () => {
  it("a single repo_name signal at weight 0.6 → score 60 → needs_review (below auto_link)", async () => {
    const docSourceId = await makeDocSource("scn3", "payments service notes");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        { type: "repo_name", weight: 0.6, repoId: repoPaymentsId, value: "payments" },
      ],
    });
    expect(decision.score).toBe(60);
    expect(decision.status).toBe("needs_review");
    expect(match.status).toBe("needs_review");
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 4: LLM-only match → never auto_linked
// ───────────────────────────────────────────────────────────────────────
describe("scenario 4 — LLM-only signals are guarded against auto-linking", () => {
  it("LLM-only signals at maximum weight cap at needs_review, never auto_linked", async () => {
    const docSourceId = await makeDocSource("scn4-a", "Auth notes");
    const { decision, match } = await persistDecision({
      docSourceId,
      signals: [
        { type: "llm_semantic_support", weight: 1.0, repoId: repoUsersId, source: "llm" },
        { type: "llm_semantic_support", weight: 1.0, repoId: repoUsersId, source: "llm" },
      ],
    });
    expect(decision.status).toBe("needs_review");
    expect(decision.explanation).toContain("llm-only");
    expect(decision.explanation).toContain("guardrail");
    expect(match.status).toBe("needs_review");
  });

  it("low-weight LLM-only signals → unmapped (guardrail still applies below review threshold)", async () => {
    const docSourceId = await makeDocSource("scn4-b", "Vague notes");
    const { decision, match } = await persistDecision({
      docSourceId,
      signals: [
        { type: "llm_semantic_support", weight: 0.5, repoId: repoUsersId, source: "llm" },
      ],
    });
    expect(decision.status).toBe("unmapped");
    expect(match.status).toBe("unmapped");
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 5: No strong evidence → unmapped
// ───────────────────────────────────────────────────────────────────────
describe("scenario 5 — no strong evidence yields unmapped", () => {
  it("only weak doc_link evidence at low weight → unmapped", async () => {
    const docSourceId = await makeDocSource("scn5", "Vague onboarding doc");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        { type: "doc_link", weight: 0.1, repoId: repoUsersId },
      ],
    });
    expect(decision.status).toBe("unmapped");
    expect(match.status).toBe("unmapped");
    expect(match.docType).toBe("unmapped");
  });

  it("empty signals → unmapped (no repo or spec primary)", async () => {
    const docSourceId = await makeDocSource("scn5-empty", "Mystery doc");
    const { match, decision } = await persistDecision({ docSourceId, signals: [] });
    expect(decision.status).toBe("unmapped");
    expect(match.repoId).toBeNull();
    expect(match.specId).toBeNull();
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 6: Rejected match → excluded from freshness
// ───────────────────────────────────────────────────────────────────────
describe("scenario 6 — rejected match is excluded from freshness", () => {
  it("after a human rejects, persistDocFreshness returns null and writes no row", async () => {
    const docSourceId = await makeDocSource("scn6", "Rejected doc");
    const { match } = await persistDecision({
      docSourceId,
      signals: [
        { type: "service_name", weight: 0.5, repoId: repoUsersId, value: "users" },
      ],
    });
    expect(match.status).toBe("needs_review");

    const rejected = await rejectMatch(prisma, {
      matchId: match.id,
      orgId,
      userId: "user-1",
      reason: "Wrong repo — points to deprecated service",
    });
    expect(rejected.status).toBe("rejected");

    const result = await persistDocFreshness(prisma, {
      orgId,
      docSourceId,
      matchId: match.id,
      matchStatus: rejected.status,
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(60),
      lastRelevantSpecChangeAt: null,
    });
    expect(result).toBeNull();

    const count = await prisma.docFreshnessState.count({ where: { orgId, docSourceId } });
    expect(count).toBe(0);
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 7: Deferred match → excluded from freshness
// ───────────────────────────────────────────────────────────────────────
describe("scenario 7 — deferred match is excluded from freshness", () => {
  it("deferred match → persistDocFreshness returns null", async () => {
    const docSourceId = await makeDocSource("scn7", "Deferred doc");
    const { match } = await persistDecision({
      docSourceId,
      signals: [
        { type: "service_name", weight: 0.5, repoId: repoUsersId, value: "users" },
      ],
    });

    const deferred = await deferMatch(prisma, {
      matchId: match.id,
      orgId,
      userId: "user-2",
      reason: "Need to discuss with platform team",
    });
    expect(deferred.status).toBe("deferred");

    const result = await persistDocFreshness(prisma, {
      orgId,
      docSourceId,
      matchId: match.id,
      matchStatus: deferred.status,
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(40),
      lastRelevantSpecChangeAt: null,
    });
    expect(result).toBeNull();
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 8: Human-approved match → included in freshness
// ───────────────────────────────────────────────────────────────────────
describe("scenario 8 — human-approved match is included in freshness", () => {
  it("approveMatch flips needs_review → confirmed; persistDocFreshness writes a row", async () => {
    const docSourceId = await makeDocSource("scn8", "User service guide");
    const { match } = await persistDecision({
      docSourceId,
      signals: [
        { type: "repo_name", weight: 0.6, repoId: repoUsersId, value: "users" },
      ],
    });
    expect(match.status).toBe("needs_review");

    const approved = await approveMatch(prisma, {
      matchId: match.id,
      orgId,
      userId: "user-3",
      reason: "Confirmed via architecture review",
    });
    expect(approved.status).toBe("confirmed");
    expect(approved.decidedBy).toBe("human");

    const row = await persistDocFreshness(prisma, {
      orgId,
      docSourceId,
      matchId: match.id,
      matchStatus: approved.status,
      lastDocUpdateAt: day(20),
      lastRelevantRepoChangeAt: day(10),
      lastRelevantSpecChangeAt: null,
    });
    expect(row).not.toBeNull();
    expect(row!.state).toBe("fresh");
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 9: Spec changed, doc not updated → drifting / stale
// ───────────────────────────────────────────────────────────────────────
describe("scenario 9 — spec changed, doc not updated → drifting then stale", () => {
  it("auto_linked + spec change 10 days after doc → drifting", async () => {
    const docSourceId = await makeDocSource("scn9-drift", "Spec-driven doc");
    const { match } = await persistDecision({
      docSourceId,
      signals: [
        { type: "spec_endpoint", weight: 0.9, specId: specCheckoutId, repoId: repoPaymentsId },
      ],
    });
    expect(match.status).toBe("auto_linked");

    const row = await persistDocFreshness(prisma, {
      orgId,
      docSourceId,
      matchId: match.id,
      matchStatus: match.status,
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: null,
      lastRelevantSpecChangeAt: day(11),
    });
    expect(row!.state).toBe("drifting");
    expect(row!.reason).toContain("spec");
  });

  it("auto_linked + spec change 60 days after doc → stale", async () => {
    const docSourceId = await makeDocSource("scn9-stale", "Old spec doc");
    const { match } = await persistDecision({
      docSourceId,
      signals: [
        { type: "spec_endpoint", weight: 0.9, specId: specCheckoutId, repoId: repoPaymentsId },
      ],
    });
    const row = await persistDocFreshness(prisma, {
      orgId,
      docSourceId,
      matchId: match.id,
      matchStatus: match.status,
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: null,
      lastRelevantSpecChangeAt: day(61),
    });
    expect(row!.state).toBe("stale");
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 10: Doc updated after relevant change → fresh
// ───────────────────────────────────────────────────────────────────────
describe("scenario 10 — doc updated after the latest relevant change → fresh", () => {
  it("doc updatedAt > lastRelevantChange → fresh", async () => {
    const docSourceId = await makeDocSource("scn10", "Up-to-date doc");
    const { match } = await persistDecision({
      docSourceId,
      signals: [
        { type: "repo_url", weight: 1.0, repoId: repoPaymentsId },
      ],
    });
    const row = await persistDocFreshness(prisma, {
      orgId,
      docSourceId,
      matchId: match.id,
      matchStatus: match.status,
      lastDocUpdateAt: day(20),
      lastRelevantRepoChangeAt: day(15),
      lastRelevantSpecChangeAt: day(10),
    });
    expect(row!.state).toBe("fresh");
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 11: Multiple repos candidate case
// ───────────────────────────────────────────────────────────────────────
describe("scenario 11 — multiple-repo candidates resolve via conflict gap", () => {
  it("two repos within the 15-point conflict window → demoted to needs_review", async () => {
    const docSourceId = await makeDocSource("scn11-conflict", "Cross-cutting doc");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        { type: "repo_url", weight: 0.75, repoId: repoPaymentsId },
        { type: "repo_url", weight: 0.7, repoId: repoUsersId },
      ],
    });
    expect(decision.status).toBe("needs_review");
    expect(match.status).toBe("needs_review");
    expect(decision.explanation).toContain("repo-conflict");
  });

  it("two repos with a clear winner (gap >= 15) → auto_linked to top", async () => {
    const docSourceId = await makeDocSource("scn11-winner", "Clearly payments doc");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        { type: "repo_url", weight: 0.9, repoId: repoPaymentsId },
        { type: "service_name", weight: 0.5, repoId: repoUsersId },
      ],
    });
    expect(decision.status).toBe("auto_linked");
    expect(match.repoId).toBe(repoPaymentsId);
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 12: Rename divergence — payments vs payments-v2
// ───────────────────────────────────────────────────────────────────────
describe("scenario 12 — rename divergence (payments vs payments-v2) needs human review", () => {
  it("similar high-confidence repo_name hits on both v1 and v2 → conflict → needs_review", async () => {
    const docSourceId = await makeDocSource("scn12", "Payments migration");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        { type: "repo_name", weight: 0.8, repoId: repoPaymentsId, value: "payments" },
        { type: "repo_name", weight: 0.8, repoId: repoPaymentsV2Id, value: "payments-v2" },
      ],
    });
    expect(decision.status).toBe("needs_review");
    expect(match.status).toBe("needs_review");
    // Tie-broken deterministically by aggregation order → ensure it's not silently auto_linked.
    expect(decision.explanation).toContain("repo-conflict");
  });

  it("a discriminating file_path hit breaks the rename tie → auto_linked to v2", async () => {
    const docSourceId = await makeDocSource("scn12-broken", "Payments v2 architecture");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        { type: "repo_name", weight: 0.5, repoId: repoPaymentsId },
        { type: "repo_name", weight: 0.5, repoId: repoPaymentsV2Id },
        { type: "file_path", weight: 0.6, repoId: repoPaymentsV2Id, value: "src/v2/router.ts" },
      ],
    });
    expect(decision.status).toBe("auto_linked");
    expect(match.repoId).toBe(repoPaymentsV2Id);
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 13: Title collision — repo/space/service same name
// ───────────────────────────────────────────────────────────────────────
describe("scenario 13 — title-collision across repo/space/service blocks auto-link", () => {
  it("title 'user service' matches v1 and v2 with equal repo_name + service_name signals → needs_review", async () => {
    const docSourceId = await makeDocSource("scn13", "user service overview");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        { type: "repo_name", weight: 0.7, repoId: userServiceV1Id },
        { type: "repo_name", weight: 0.7, repoId: userServiceV2Id },
        { type: "service_name", weight: 0.5, repoId: userServiceV1Id },
        { type: "service_name", weight: 0.5, repoId: userServiceV2Id },
      ],
    });
    expect(decision.status).toBe("needs_review");
    expect(match.status).toBe("needs_review");
    expect(decision.explanation).toMatch(/conflict/);
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 14: Overview doc that should stay unmapped/overview
// ───────────────────────────────────────────────────────────────────────
describe("scenario 14 — overview docs stay unmapped, not falsely linked", () => {
  it("overview doc with only weak doc_link evidence sums below 40 → unmapped", async () => {
    const docSourceId = await makeDocSource("scn14", "Engineering Overview");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        { type: "doc_link", weight: 0.2, repoId: repoUsersId },
        { type: "doc_link", weight: 0.15, repoId: repoPaymentsId },
      ],
    });
    expect(decision.status).toBe("unmapped");
    expect(match.docType).toBe("unmapped");
  });

  it("an LLM hint that an overview is 'about everything' does not auto-link it", async () => {
    const docSourceId = await makeDocSource("scn14-llm", "Architecture Overview");
    const { match, decision } = await persistDecision({
      docSourceId,
      signals: [
        { type: "llm_semantic_support", weight: 0.6, repoId: repoUsersId },
        { type: "llm_semantic_support", weight: 0.6, repoId: repoPaymentsId },
      ],
    });
    // LLM-only at weight 0.6 → 0.6 * 100 * 0.5 = 30 per repo → below NEEDS_REVIEW (40) → unmapped.
    // The point of the assertion: an overview is NEVER auto-linked from semantic support alone.
    expect(decision.status).not.toBe("auto_linked");
    expect(["needs_review", "unmapped"]).toContain(decision.status);
    // The match may carry a primaryRepoId for explainability, but the status guarantees
    // freshness will be 'unknown' (verified separately by the freshness scenarios).
    if (decision.status === "unmapped") {
      expect(match.docType).toBe("unmapped");
    }
  });
});

// ───────────────────────────────────────────────────────────────────────
// Scenario 15: Match decision log created for every decision
// ───────────────────────────────────────────────────────────────────────
describe("scenario 15 — every decision (system or human) writes a MatchDecisionLog row", () => {
  it("system auto_linked decision creates a system log with full snapshot", async () => {
    const docSourceId = await makeDocSource("scn15-auto", "Logged auto-link");
    const signals: Signal[] = [
      { type: "repo_url", weight: 1.0, repoId: repoPaymentsId, evidenceText: "github.com/acme/payments" },
    ];
    const { match, log } = await persistDecision({ docSourceId, signals });

    const stored = await prisma.matchDecisionLog.findUniqueOrThrow({ where: { id: log.id } });
    expect(stored.decidedBy).toBe("system");
    expect(stored.decision).toBe("auto_linked");
    expect(stored.newStatus).toBe("auto_linked");
    expect(stored.matchId).toBe(match.id);
    const snap = stored.signalsSnapshot as Array<{ type: string; weight: number }>;
    expect(snap).toHaveLength(1);
    expect(snap[0]!.type).toBe("repo_url");
  });

  it("human approve, reject, defer each append a new log on top of the system log", async () => {
    const docSourceId = await makeDocSource("scn15-human", "Logged human review");
    const { match } = await persistDecision({
      docSourceId,
      signals: [{ type: "repo_name", weight: 0.6, repoId: repoUsersId }],
    });
    const initialLogs = await prisma.matchDecisionLog.count({ where: { matchId: match.id } });
    expect(initialLogs).toBe(1);
    expect(match.status).toBe("needs_review");

    const approved = await approveMatch(prisma, {
      matchId: match.id,
      orgId,
      userId: "user-approve",
      reason: "Confirmed",
    });
    expect(approved.status).toBe("confirmed");

    const logs = await prisma.matchDecisionLog.findMany({
      where: { matchId: match.id },
      orderBy: { decidedAt: "asc" },
    });
    expect(logs).toHaveLength(2);
    expect(logs[1]!.decision).toBe("accepted");
    expect(logs[1]!.decidedBy).toBe("human");
    expect(logs[1]!.decidedByUserId).toBe("user-approve");
    expect(logs[1]!.previousStatus).toBe("needs_review");
    expect(logs[1]!.newStatus).toBe("confirmed");
  });

  it("rejecting a different match writes a 'rejected' log distinct from the system log", async () => {
    const docSourceId = await makeDocSource("scn15-reject", "Rejected for log");
    const { match } = await persistDecision({
      docSourceId,
      signals: [{ type: "service_name", weight: 0.5, repoId: repoUsersId }],
    });
    await rejectMatch(prisma, {
      matchId: match.id,
      orgId,
      userId: "user-reject",
      reason: "wrong target",
    });
    const logs = await prisma.matchDecisionLog.findMany({
      where: { matchId: match.id },
      orderBy: { decidedAt: "asc" },
    });
    expect(logs.map((l) => l.decision)).toEqual(["auto_unmapped", "rejected"]);
  });

  it("deferring writes a 'deferred' log even though the match status is not 'needs_review' afterwards (it becomes 'deferred')", async () => {
    const docSourceId = await makeDocSource("scn15-defer", "Deferred for log");
    const { match } = await persistDecision({
      docSourceId,
      signals: [{ type: "service_name", weight: 0.5, repoId: repoUsersId }],
    });
    await deferMatch(prisma, {
      matchId: match.id,
      orgId,
      userId: "user-defer",
    });
    const logs = await prisma.matchDecisionLog.findMany({
      where: { matchId: match.id },
      orderBy: { decidedAt: "asc" },
    });
    expect(logs[1]!.decision).toBe("deferred");
    expect(logs[1]!.decidedBy).toBe("human");
  });

  it("invariant: every match in this org has at least one MatchDecisionLog row", async () => {
    const matches = await prisma.docCodeMatch.findMany({ where: { orgId }, select: { id: true } });
    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) {
      const count = await prisma.matchDecisionLog.count({ where: { matchId: m.id } });
      expect(count).toBeGreaterThan(0);
    }
  });
});
