import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@prisma/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@prisma/client")>();
  const mockPrisma = {
    confluencePage: { findMany: vi.fn() },
    freshnessScore: { deleteMany: vi.fn(), create: vi.fn() },
    docCodeMatch: { findFirst: vi.fn(), findUnique: vi.fn() },
    docFreshnessState: {
      // S2.1 — persistDocFreshnessFromDecision now reads .state off the
      // upsert result to decide whether to write a transition row. Default
      // the mock to echo the create payload so existing tests don't need
      // per-case mockResolvedValue setup; tests that care about the response
      // shape still override via mockResolvedValueOnce.
      upsert: vi.fn().mockImplementation(({ create }: { create: { state: string } }) =>
        Promise.resolve({ id: "fs-mock", ...create }),
      ),
      findUnique: vi.fn().mockResolvedValue(null),
      deleteMany: vi.fn(),
    },
    // S2.1 — transition writer used inside persistDocFreshnessFromDecision.
    docFreshnessStateTransition: { create: vi.fn().mockResolvedValue({}) },
    // P1.4b — auto-close path adds updateMany to the mock surface.
    docUpdateProposal: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    spec: { findUnique: vi.fn().mockResolvedValue(null) },
    // P2.9 — evergreen lookup. Tests that don't care default to false.
    docSource: { findUnique: vi.fn().mockResolvedValue({ evergreen: false }) },
    confluenceConnection: { update: vi.fn().mockResolvedValue({}) },
    // P1.4a — event-driven freshness reads
    repoChangeEvent: { findMany: vi.fn().mockResolvedValue([]) },
    specChangeSignal: { findMany: vi.fn().mockResolvedValue([]) },
    // P2.4 — per-org overrides; tests don't customize, default null = use shared defaults
    organizationSettings: { findUnique: vi.fn().mockResolvedValue(null) },
  };
  // Preserve the real Prisma namespace export so code that uses
  // Prisma.JsonNull / Prisma.InputJsonValue (e.g. docUpdateProposal) works.
  return { ...actual, PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("../../integrations/claude.client.js", () => ({
  callClaude: vi.fn(),
  SUMMARY_SYSTEM_PROMPT: "summarize",
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import { PrismaClient } from "@prisma/client";
import { callClaude } from "../../integrations/claude.client.js";
import { Queue } from "bullmq";
import { process } from "../../jobs/computeFreshness.js";
import type { Job } from "bullmq";
import type { ComputeFreshnessPayload } from "@antatlas/shared";

function makePrisma() {
  return new (PrismaClient as unknown as new () => ReturnType<typeof PrismaClient>)() as ReturnType<typeof PrismaClient>;
}

function makeJob(data: ComputeFreshnessPayload): Job<ComputeFreshnessPayload> {
  return { data } as Job<ComputeFreshnessPayload>;
}

interface PageOverrides {
  id?: string;
  title?: string;
  docSourceId?: string | null;
  lastUpdatedAt?: Date;
  freshnessScores?: Array<{ score: string }>;
  codeDate?: Date | null;
  fileSha?: string;
}

function makePage(over: PageOverrides = {}) {
  return {
    id: over.id ?? "page-1",
    title: over.title ?? "Test Page",
    docSourceId: "docSourceId" in over ? over.docSourceId : "ds-1",
    lastUpdatedAt: over.lastUpdatedAt ?? new Date("2024-06-01T00:00:00Z"),
    freshnessScores: over.freshnessScores ?? [],
    docCodeRefs:
      over.codeDate === null
        ? []
        : [
            {
              file: {
                lastCommitDate: over.codeDate ?? new Date("2024-05-30T00:00:00Z"),
                lastCommitSha: over.fileSha ?? "abc123",
                lastCommitAuthor: "alice",
                repo: { name: "my-repo" },
              },
            },
          ],
  };
}

function setMatchStatus(
  prisma: ReturnType<typeof makePrisma>,
  status: string | null,
  opts: { repoId?: string | null; specId?: string | null } = {},
) {
  (prisma.docCodeMatch.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
    status === null
      ? null
      : {
          id: "match-1",
          status,
          repoId: "repoId" in opts ? opts.repoId : "repo-1",
          specId: "specId" in opts ? opts.specId : null,
        },
  );
}

describe("computeFreshness — trusted matches produce a FreshnessScore", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
  });

  it("auto_linked + code changed before doc → fresh score written", async () => {
    const docDate = new Date("2024-06-10T00:00:00Z");
    const codeDate = new Date("2024-06-05T00:00:00Z");
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ lastUpdatedAt: docDate, codeDate }),
    ]);
    setMatchStatus(prisma, "auto_linked");

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ score: "fresh", staleDays: 0 }),
      }),
    );
    expect(prisma.docFreshnessState.upsert).toHaveBeenCalled();
  });

  it("confirmed (human-approved) + code 45 days after doc → stale score written", async () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-02-15T00:00:00Z");
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-stale", lastUpdatedAt: docDate, codeDate }),
    ]);
    setMatchStatus(prisma, "confirmed");
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("Code changed significantly");

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ score: "stale" }),
      }),
    );
  });

  it("auto_linked + previously stale → score downgrade triggers Slack alert", async () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-04-30T00:00:00Z"); // 119 days → dead
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({
        id: "page-3",
        title: "Dead Page",
        lastUpdatedAt: docDate,
        codeDate,
        freshnessScores: [{ score: "stale" }],
      }),
    ]);
    setMatchStatus(prisma, "auto_linked");
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("Major overhaul");

    await process(makeJob({ orgId: "org-1" }));

    expect(Queue).toHaveBeenCalled();
    const queueInstance = (Queue as ReturnType<typeof vi.fn>).mock.results[0].value;
    expect(queueInstance.add).toHaveBeenCalledWith(
      "send-slack-alert",
      expect.objectContaining({ pageId: "page-3", previousScore: "stale", newScore: "dead" }),
    );
  });

  it("auto_linked + fresh → no LLM call (preserves prior behaviour)", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({
        lastUpdatedAt: new Date("2024-06-01T00:00:00Z"),
        codeDate: new Date("2024-06-03T00:00:00Z"),
      }),
    ]);
    setMatchStatus(prisma, "auto_linked");

    await process(makeJob({ orgId: "org-1" }));

    expect(callClaude).not.toHaveBeenCalled();
  });

  it("auto_linked + no linked files → fresh score (no code to drift from)", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-5", lastUpdatedAt: new Date("2024-01-01"), codeDate: null }),
    ]);
    setMatchStatus(prisma, "auto_linked");

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ score: "fresh", staleDays: 0 }),
      }),
    );
  });
});

describe("computeFreshness — untrusted matches are blocked from producing freshness", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
  });

  it.each([
    ["needs_review"],
    ["rejected"],
    ["unmapped"],
    ["deferred"],
  ])("%s match → NO FreshnessScore created and any existing row is deleted", async (status) => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-04-30T00:00:00Z"); // would have been dead under old logic
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: `page-${status}`, lastUpdatedAt: docDate, codeDate }),
    ]);
    setMatchStatus(prisma, status);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).not.toHaveBeenCalled();
    expect(prisma.freshnessScore.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { pageId: `page-${status}` } }),
    );
  });

  it("untrusted match still records DocFreshnessState (state is decided by the helper)", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-nr", lastUpdatedAt: new Date("2024-01-01"), codeDate: new Date("2024-04-30") }),
    ]);
    setMatchStatus(prisma, "needs_review");

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docFreshnessState.upsert).toHaveBeenCalled();
  });

  it("untrusted match never triggers a Slack downgrade alert (drift signal is suppressed)", async () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-04-30T00:00:00Z");
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({
        id: "page-no-alert",
        lastUpdatedAt: docDate,
        codeDate,
        freshnessScores: [{ score: "stale" }],
      }),
    ]);
    setMatchStatus(prisma, "rejected");

    await process(makeJob({ orgId: "org-1" }));

    expect(Queue).not.toHaveBeenCalled();
  });

  it("auto_linked match with NULL repoId (repo deleted, FK SetNull) is treated as untrusted — no false-positive 'fresh' (T10)", async () => {
    // Regression: when a Repository row is deleted, DocCodeMatch.repoId is set to null
    // by the SetNull cascade, but the row keeps status='auto_linked'. The old trust gate
    // checked only status, so a doc with no remaining linked files would still be
    // reported "fresh" (codeLastChangedAt=null + score defaults to fresh).
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-orphan-repo", lastUpdatedAt: new Date("2024-01-01"), codeDate: null }),
    ]);
    setMatchStatus(prisma, "auto_linked", { repoId: null });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).not.toHaveBeenCalled();
    expect(prisma.freshnessScore.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { pageId: "page-orphan-repo" } }),
    );
    // DocFreshnessState IS upserted, but with state='unknown' — never 'fresh'.
    // Without this assertion, the old code passed because it wrote state='fresh'
    // (computeDocFreshness saw a trusted status + all-null inputs → "fresh").
    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("unknown");
    expect(upsertCall.update.state).toBe("unknown");
  });

  it("confirmed match with NULL repoId AND null specId is treated as untrusted (no target) (T10)", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-confirmed-orphan", lastUpdatedAt: new Date("2024-06-01"), codeDate: null }),
    ]);
    setMatchStatus(prisma, "confirmed", { repoId: null, specId: null });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).not.toHaveBeenCalled();
    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("unknown");
  });

  it("auto_linked + null FK + drifted code on legacy DocCodeRef → state=unknown, no proposal (BUG #1 regression)", async () => {
    // The most dangerous variant: linked files still exist on the page (legacy
    // DocCodeRef), so codeDate is non-null, but the match's repo FK was nulled.
    // Old code wrote state='stale' to DocFreshnessState (computeDocFreshness saw
    // auto_linked + lastRelevantRepoChange after doc → stale) AND then created a
    // DocUpdateProposal off that fabricated drift. New code coerces to 'unknown'.
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-04-30T00:00:00Z");
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-bug1", lastUpdatedAt: docDate, codeDate }),
    ]);
    setMatchStatus(prisma, "auto_linked", { repoId: null, specId: null });

    await process(makeJob({ orgId: "org-1" }));

    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("unknown");
    expect(upsertCall.update.state).toBe("unknown");
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
  });

  it("auto_linked match with specId only (no repoId) IS trusted (spec target survives repo delete) (T10)", async () => {
    // The trust gate accepts either a repo OR a spec target — covers the future spec subsystem.
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-spec-only", lastUpdatedAt: new Date("2024-06-01"), codeDate: null }),
    ]);
    setMatchStatus(prisma, "auto_linked", { repoId: null, specId: "spec-future-1" });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ score: "fresh" }),
      }),
    );
  });

  it("page with no docSource (orphan) is treated as untrusted — no FreshnessScore", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({
        id: "page-orphan",
        docSourceId: null,
        lastUpdatedAt: new Date("2024-01-01"),
        codeDate: new Date("2024-04-30"),
      }),
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).not.toHaveBeenCalled();
    expect(prisma.docFreshnessState.upsert).not.toHaveBeenCalled();
    expect(prisma.docCodeMatch.findFirst).not.toHaveBeenCalled();
  });
});

describe("computeFreshness — spec drift (N2)", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
  });

  it("spec-only match where Spec.lastModifiedAt is after the doc → stale", async () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const specChangedAt = new Date("2024-02-15T00:00:00Z"); // 45 days after doc → stale
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-spec-stale", lastUpdatedAt: docDate, codeDate: null }),
    ]);
    setMatchStatus(prisma, "auto_linked", { repoId: null, specId: "spec-1" });
    (prisma.spec.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({ lastModifiedAt: specChangedAt });
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("spec changed");

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ score: "stale" }),
      }),
    );
  });

  it("spec drift later than code drift drives staleDays", async () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-01-10T00:00:00Z"); // 9 days → fresh on its own
    const specChangedAt = new Date("2024-04-01T00:00:00Z"); // 91 days → dead
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-spec-drift", lastUpdatedAt: docDate, codeDate }),
    ]);
    setMatchStatus(prisma, "auto_linked", { repoId: "repo-1", specId: "spec-1" });
    (prisma.spec.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({ lastModifiedAt: specChangedAt });
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("spec churned");

    await process(makeJob({ orgId: "org-1" }));

    const call = (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(call.data.score).toBe("dead");
    expect(call.data.staleDays).toBeGreaterThanOrEqual(90);
  });

  it("breaking SpecChangeSignal demotes the doc to stale immediately (P1.4a Filter 3)", async () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const specChangedAt = new Date("2024-02-01T00:00:00Z");
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-spec-state", lastUpdatedAt: docDate, codeDate: null }),
    ]);
    setMatchStatus(prisma, "auto_linked", { repoId: null, specId: "spec-1" });
    // The legacy Spec.lastModifiedAt is no longer load-bearing for the new
    // freshness path — what matters is whether a breaking SpecChangeSignal
    // has been recorded.
    (prisma.specChangeSignal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "sig-break-1",
        eventId: "evt-1",
        changeType: "endpoint_removed",
        pointer: "POST /orders",
        event: { id: "evt-1", authoredAt: specChangedAt },
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docFreshnessState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          state: "stale",
          evidenceSignalIds: ["sig-break-1"],
          lastRelevantSpecChangeAt: specChangedAt,
        }),
      }),
    );
  });

  it("does NOT look up Spec.lastModifiedAt when match has no specId (avoids extra round-trip)", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ lastUpdatedAt: new Date("2024-06-01"), codeDate: new Date("2024-06-03") }),
    ]);
    setMatchStatus(prisma, "auto_linked", { repoId: "repo-1", specId: null });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.spec.findUnique).not.toHaveBeenCalled();
  });
});

// B5.1 — syncStage is part of the org-wide sync chain (ingest → link → compute).
// A targeted compute (pageIds present, dispatched after a single match edit per
// B4.5) is a side channel. It must not stamp the connection as "done" because
// an in-flight org sync may still be running ingestion or linking, and a
// premature "done" would visually close the sync in the dashboard.
describe("B5.1 — targeted compute does not touch ConfluenceConnection.syncStage", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
  });

  it("org-wide compute (no pageIds) writes syncStage='done'", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ lastUpdatedAt: new Date("2024-06-01"), codeDate: new Date("2024-05-30") }),
    ]);
    setMatchStatus(prisma, "auto_linked");

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.confluenceConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1" },
        data: expect.objectContaining({ syncStage: "done" }),
      }),
    );
  });

  it("targeted compute (pageIds present) skips the syncStage write entirely", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-7", lastUpdatedAt: new Date("2024-06-01"), codeDate: new Date("2024-05-30") }),
    ]);
    setMatchStatus(prisma, "auto_linked");

    await process(makeJob({ orgId: "org-1", pageIds: ["page-7"] }));

    expect(prisma.confluenceConnection.update).not.toHaveBeenCalled();
  });

  it("targeted compute that throws still skips the syncStage write (error path mirrors success)", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("simulated DB failure"),
    );

    await expect(process(makeJob({ orgId: "org-1", pageIds: ["page-7"] }))).rejects.toThrow(
      "simulated DB failure",
    );

    expect(prisma.confluenceConnection.update).not.toHaveBeenCalled();
  });

  it("org-wide compute that throws still records the error on syncStage", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("simulated DB failure"),
    );

    await expect(process(makeJob({ orgId: "org-1" }))).rejects.toThrow("simulated DB failure");

    expect(prisma.confluenceConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          syncStage: "done",
          syncError: "simulated DB failure",
        }),
      }),
    );
  });
});

// B5.6: a reviewer can reject/defer a match BETWEEN persistDocFreshness (which
// reads match.status via the matchStatusForFreshness arg passed by the worker)
// and maybeCreateProposal (which re-reads match.status as a B5.2 trust gate).
// In that race window, computeFreshness reaches the proposal-creation branch
// thinking the match is trusted, but maybeCreateProposal's findUnique sees
// the post-rejection state and returns reason="untrusted". The proposal must
// NOT be created — and the suppression must be observable.
describe("B5.6 — mid-compute rejection race suppresses the proposal", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
  });

  it("trusted at freshness write but rejected before proposal create → no proposal created", async () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-01-15T00:00:00Z"); // 14 days → drifting
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-race", lastUpdatedAt: docDate, codeDate }),
    ]);
    // Outer read in computeFreshness: match looks trusted.
    setMatchStatus(prisma, "auto_linked");
    // persistDocFreshness writes a drifting row (the upsert mock returns it).
    (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "dfs-race",
      state: "drifting",
    });
    // Race: by the time maybeCreateProposal's trust gate (findUnique) runs,
    // a reviewer has flipped status=rejected. B5.2 returns reason="untrusted".
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "rejected",
    });

    await process(makeJob({ orgId: "org-1" }));

    // The suppression invariant: no proposal row created in this race.
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
    // The trust gate was actually consulted.
    expect(prisma.docCodeMatch.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "match-1" } }),
    );
  });
});

// ───────────────────────────────────────────────────────────────────────────
// P1.4c — Worked-example regression suite.
//
// Stable fixtures from §7 of the freshness decision-logic memory. Each case
// pins one of the 4-filter chain branches end-to-end via mocked Prisma. If
// any of these flip, freshness has drifted and the algorithm change needs
// explicit reviewer sign-off.
//
//   A. spec endpoint removed   → state=stale (Filter 3, breaking)
//   B. spec endpoint added     → state=drifting (Filter 4, non-breaking)
//   C. code-only refactor      → state=drifting (Filter 4, weight ≥ 0.4)
//   D. test-only change        → state=fresh   (Filter 2 drops sub-threshold)
// ───────────────────────────────────────────────────────────────────────────

describe("computeFreshness — P1.4c worked examples", () => {
  let prisma: ReturnType<typeof makePrisma>;

  const DOC_UPDATED = new Date("2026-04-01T00:00:00Z");
  const RECENT_EVENT_AT = new Date("2026-04-05T00:00:00Z");      // 4 days after doc
  const OLD_EVENT_AT = new Date("2026-02-15T00:00:00Z");          // 45 days before doc

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({
        id: "page-fixture",
        docSourceId: "ds-fixture",
        lastUpdatedAt: DOC_UPDATED,
        codeDate: null,
      }),
    ]);
    // Make upsert echo back a row so the proposal-creation guard
    // (`if (newFreshnessState && match?.id ...)`) passes through.
    (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mockImplementation(
      ({ create }: { create: { state: string } }) =>
        Promise.resolve({ id: "dfs-1", state: create.state }),
    );
    // Trust gate (used in maybeCreateProposal): the match is auto_linked.
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "auto_linked",
    });
    // No prior proposal (clean slate).
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  });

  it("A — endpoint removed → state=stale immediately, evidenceSignalIds populated", async () => {
    setMatchStatus(prisma, "auto_linked", { repoId: "repo-1", specId: "spec-1" });

    // Filter 2: a relevant API event exists (spec file touched at high weight)
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "evt-A", authoredAt: RECENT_EVENT_AT, fileSignals: [{ weight: 1.0 }] },
    ]);
    // Filter 3: ENDPOINT_REMOVED is in BREAKING_SPEC_CHANGES
    (prisma.specChangeSignal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "sig-A",
        eventId: "evt-A",
        changeType: "endpoint_removed",
        pointer: "POST /orders",
        event: { id: "evt-A", authoredAt: RECENT_EVENT_AT },
      },
    ]);

    await process(makeJob({ orgId: "org-1" }));

    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create).toMatchObject({
      state: "stale",
      evidenceSignalIds: ["sig-A"],
      evidenceEventIds: ["evt-A"],
    });
    expect(upsertCall.create.reason).toContain("endpoint_removed");
    // Stale state with a trusted match → proposal opens
    expect(prisma.docUpdateProposal.create).toHaveBeenCalled();
  });

  it("B — endpoint added (non-breaking) + recent event → state=drifting", async () => {
    setMatchStatus(prisma, "auto_linked", { repoId: "repo-1", specId: "spec-1" });

    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "evt-B", authoredAt: RECENT_EVENT_AT, fileSignals: [{ weight: 1.0 }] },
    ]);
    // No breaking signals — endpoint_added isn't in BREAKING_SPEC_CHANGES
    (prisma.specChangeSignal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await process(makeJob({ orgId: "org-1" }));

    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create).toMatchObject({
      state: "drifting",
      evidenceEventIds: ["evt-B"],
      evidenceSignalIds: [],
    });
    // Drifting with a trusted match → proposal opens
    expect(prisma.docUpdateProposal.create).toHaveBeenCalled();
  });

  it("C — code-only refactor (no spec touched) → state=drifting (weight ≥ threshold)", async () => {
    setMatchStatus(prisma, "auto_linked", { repoId: "repo-1", specId: null });

    // A handler.ts edit: API category, weight 1.0 — passes Filter 2
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "evt-C", authoredAt: RECENT_EVENT_AT, fileSignals: [{ weight: 1.0 }] },
    ]);
    // No spec attached on this match
    (prisma.specChangeSignal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await process(makeJob({ orgId: "org-1" }));

    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create).toMatchObject({
      state: "drifting",
      evidenceEventIds: ["evt-C"],
    });
  });

  it("D — test-only change → state=fresh (Filter 2 query removes sub-threshold events)", async () => {
    setMatchStatus(prisma, "auto_linked", { repoId: "repo-1", specId: null });

    // The actual prisma query in computeFreshness has
    //   fileSignals: { some: { weight: { gte: RELEVANCE_THRESHOLD } } }
    // so events with only test-weight (0.1) signals are excluded by the DB.
    // Mock therefore returns empty — that's exactly what Filter 2 produces.
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.specChangeSignal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    await process(makeJob({ orgId: "org-1" }));

    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create).toMatchObject({
      state: "fresh",
      evidenceEventIds: [],
      evidenceSignalIds: [],
    });
    // Fresh state opens no proposal; on the auto-close path it returns
    // count=0 since none were open to begin with — either way: no create.
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
  });

  it("D-cousin — old (>30d) code-only event → state=stale (Filter 4 escalation)", async () => {
    // Same mechanics as C but the relevant event is far past the drifting window.
    setMatchStatus(prisma, "auto_linked", { repoId: "repo-1", specId: null });
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-fixture", docSourceId: "ds-fixture", lastUpdatedAt: DOC_UPDATED, codeDate: null }),
    ]);

    // Event authored 60 days AFTER the doc — i.e. doc is 60 days behind, > 30d threshold
    const farFuture = new Date(DOC_UPDATED.getTime() + 60 * 86400_000);
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "evt-old", authoredAt: farFuture, fileSignals: [{ weight: 1.0 }] },
    ]);
    (prisma.specChangeSignal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    // suppress unused
    void OLD_EVENT_AT;

    await process(makeJob({ orgId: "org-1" }));

    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create).toMatchObject({
      state: "stale",
      evidenceEventIds: ["evt-old"],
    });
  });
});

// P2.4 / P2.7 / P2.8 / P2.9 / P2.10 — settings + downweights flow.
describe("computeFreshness — Phase 2 integration (settings + downweights)", () => {
  let prisma: ReturnType<typeof makePrisma>;
  const DOC_UPDATED = new Date("2026-04-01T00:00:00Z");

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    setMatchStatus(prisma, "auto_linked", { repoId: "repo-1", specId: null });
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-1", docSourceId: "ds-1", lastUpdatedAt: DOC_UPDATED, codeDate: null }),
    ]);
    (prisma.specChangeSignal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.docSource.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({ evergreen: false });
  });

  it("P2.4 — applies the org's relevanceThreshold override (a doc-only event passes when threshold=0.5 — fails when 0.7)", async () => {
    // Doc-only event: stored weight 0.6, category 'doc'.
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-doc",
        authoredAt: new Date(DOC_UPDATED.getTime() + 5 * 86400_000),
        commitKind: null,
        fileSignals: [{ weight: 0.6, category: "doc" }],
      },
    ]);

    // Run 1: threshold=0.5 → event qualifies → state=drifting
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      relevanceThreshold: 0.5,
    });
    await process(makeJob({ orgId: "org-1" }));
    let upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("drifting");

    // Run 2: threshold=0.7 → event filtered out → state=fresh
    vi.clearAllMocks();
    setMatchStatus(prisma, "auto_linked", { repoId: "repo-1", specId: null });
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-1", docSourceId: "ds-1", lastUpdatedAt: DOC_UPDATED, codeDate: null }),
    ]);
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-doc",
        authoredAt: new Date(DOC_UPDATED.getTime() + 5 * 86400_000),
        commitKind: null,
        fileSignals: [{ weight: 0.6, category: "doc" }],
      },
    ]);
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      relevanceThreshold: 0.7,
    });
    (prisma.docSource.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({ evergreen: false });
    await process(makeJob({ orgId: "org-1" }));
    upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("fresh");
  });

  it("P2.4 — applies the org's driftingMaxDays override (an event 14d out → drifting at default 30d, stale at override 7d)", async () => {
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-1",
        authoredAt: new Date(DOC_UPDATED.getTime() + 14 * 86400_000),
        commitKind: null,
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);

    // Override: drift cutoff = 7 days. 14 > 7 → stale.
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      driftingMaxDays: 7,
    });
    await process(makeJob({ orgId: "org-1" }));
    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("stale");
  });

  it("P2.4 — applies categoryWeights override (api downweighted to 0.3 falls below 0.4 threshold)", async () => {
    // The org overrides api weight to 0.3 — below the default threshold of 0.4.
    // The single api event should be filtered out → state=fresh.
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-1",
        authoredAt: new Date(DOC_UPDATED.getTime() + 5 * 86400_000),
        commitKind: null,
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      categoryWeights: { api: 0.3 },
    });
    await process(makeJob({ orgId: "org-1" }));
    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("fresh");
  });

  it("P2.8 — commitKind=refactor halves effective weight (api event 1.0 → 0.5, still passes default threshold 0.4)", async () => {
    // A refactor on an api file: 1.0 × 0.5 = 0.5, still >= 0.4 → drifting.
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-refactor",
        authoredAt: new Date(DOC_UPDATED.getTime() + 5 * 86400_000),
        commitKind: "refactor",
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    await process(makeJob({ orgId: "org-1" }));
    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("drifting");
  });

  it("P2.8 — commitKind=chore on a doc file (0.6 × 0.5 = 0.3) falls below threshold → state=fresh", async () => {
    // Without the multiplier the event would qualify (doc weight 0.6 ≥ 0.4);
    // with the chore multiplier it doesn't (0.3 < 0.4).
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-chore",
        authoredAt: new Date(DOC_UPDATED.getTime() + 5 * 86400_000),
        commitKind: "chore",
        fileSignals: [{ weight: 0.6, category: "doc" }],
      },
    ]);
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    await process(makeJob({ orgId: "org-1" }));
    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("fresh");
  });

  it("P2.9 — DocSource.evergreen=true on a doc with otherwise drifting events → state=fresh with evergreen reason", async () => {
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-1",
        authoredAt: new Date(DOC_UPDATED.getTime() + 10 * 86400_000),
        commitKind: null,
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    (prisma.docSource.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({ evergreen: true });
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    await process(makeJob({ orgId: "org-1" }));
    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("fresh");
    expect(upsertCall.create.reason).toContain("evergreen");
  });

  it("P2.9 — evergreen does NOT override breaking spec changes (still stale)", async () => {
    setMatchStatus(prisma, "auto_linked", { repoId: "repo-1", specId: "spec-1" });
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-1", docSourceId: "ds-1", lastUpdatedAt: DOC_UPDATED, codeDate: null }),
    ]);
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (prisma.specChangeSignal.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "sig-1",
        eventId: "evt-1",
        changeType: "endpoint_removed",
        pointer: "POST /orders",
        event: { id: "evt-1", authoredAt: new Date(DOC_UPDATED.getTime() + 1 * 86400_000) },
      },
    ]);
    (prisma.docSource.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({ evergreen: true });
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    await process(makeJob({ orgId: "org-1" }));
    const upsertCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(upsertCall.create.state).toBe("stale");
    expect(upsertCall.create.evidenceSignalIds).toEqual(["sig-1"]);
  });

  it("P2.10 — noLLMMode=true skips the change-summary callClaude (state still computed deterministically)", async () => {
    // Set up a stale-producing event so the summary code path WOULD fire
    // without the gate.
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-1",
        authoredAt: new Date(DOC_UPDATED.getTime() + 60 * 86400_000),
        commitKind: null,
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      noLLMMode: true,
    });
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("a summary");

    await process(makeJob({ orgId: "org-1" }));

    // Freshness state is computed (deterministic) AND callClaude is gated.
    expect(prisma.docFreshnessState.upsert).toHaveBeenCalled();
    expect(callClaude).not.toHaveBeenCalled();
  });

  it("P2.10 — without noLLMMode (default), the summary path still fires for stale + with related commits", async () => {
    // Sanity check that the gate is the ONLY thing suppressing callClaude.
    // Reuse the same fixtures as the previous test but with noLLMMode=false.
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-1",
        authoredAt: new Date(DOC_UPDATED.getTime() + 60 * 86400_000),
        commitKind: null,
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({
        id: "page-1",
        docSourceId: "ds-1",
        lastUpdatedAt: DOC_UPDATED,
        // Provide a real DocCodeRef-linked file so relatedCommits is non-empty.
        codeDate: new Date(DOC_UPDATED.getTime() + 60 * 86400_000),
      }),
    ]);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("a summary");

    await process(makeJob({ orgId: "org-1" }));

    expect(callClaude).toHaveBeenCalledTimes(1);
  });
});
