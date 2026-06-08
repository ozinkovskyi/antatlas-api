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
    // F3 (B2) escalation — `update` used to escalate drifting→stale on an
    // already-open proposal.
    docUpdateProposal: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    spec: { findUnique: vi.fn().mockResolvedValue(null) },
    // P2.9 — evergreen lookup. Tests that don't care default to false.
    docSource: { findUnique: vi.fn().mockResolvedValue({ evergreen: false }) },
    // P1 cancel: compute polls findUnique to read syncCancelRequestedAt.
    // Default to "no cancel" so legacy tests stay happy-path.
    confluenceConnection: {
      update: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue({ syncCancelRequestedAt: null }),
    },
    // P1.4a — event-driven freshness reads
    repoChangeEvent: { findMany: vi.fn().mockResolvedValue([]) },
    specChangeSignal: { findMany: vi.fn().mockResolvedValue([]) },
    // P2.4 — per-org overrides; tests don't customize, default null = use shared defaults
    organizationSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    // Trust-gate observability — single create per skipped page so the
    // diagnostics endpoint can group by reason.
    freshnessSkipEvent: { create: vi.fn().mockResolvedValue({}) },
  };
  // Preserve the real Prisma namespace export so code that uses
  // Prisma.JsonNull / Prisma.InputJsonValue (e.g. docUpdateProposal) works.
  return { ...actual, PrismaClient: vi.fn(() => mockPrisma) };
});

// Win #15b — `makeRoleCaller(role)` returns a `(system, user) => …` with
// the model pre-bound. In tests we wire it to return the SAME `callClaude`
// mock so existing `expect(callClaude).toHaveBeenCalled` assertions keep
// working regardless of whether the caller uses callClaude directly or
// goes through the role-caller helper.
const callClaudeMock = vi.hoisted(() => vi.fn());
vi.mock("../../integrations/claude.client.js", () => ({
  callClaude: callClaudeMock,
  SUMMARY_SYSTEM_PROMPT: "summarize",
  modelForRole: vi.fn(() => "test-model"),
  makeRoleCaller: vi.fn(() => callClaudeMock),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

// F3 (B2) — mock the queues module so we can assert llmQueue.add calls
// from the drafter trigger. The bullmq mock above only intercepts NEW
// Queue() calls; queues.ts constructs its instances at module load, so
// we replace the module wholesale.
const mockLlmQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../queues.js", () => ({
  llmQueue: { add: mockLlmQueueAdd, close: vi.fn() },
  freshnessQueue: { add: vi.fn(), close: vi.fn() },
  webhookQueue: { add: vi.fn(), close: vi.fn() },
  confluenceQueue: { add: vi.fn(), close: vi.fn() },
  githubQueue: { add: vi.fn(), close: vi.fn() },
  architectureQueue: { add: vi.fn(), close: vi.fn() },
  docGenerationQueue: { add: vi.fn(), close: vi.fn() },
  connection: {},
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
  opts: { repoId?: string | null; specId?: string | null; score?: number | null } = {},
) {
  (prisma.docCodeMatch.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
    status === null
      ? null
      : {
          id: "match-1",
          status,
          // Win #17 — match score is now read by the low-signal drafter gate.
          // Default to 80 (above the 50 threshold) so existing tests that
          // don't care about the gate keep their pre-Win-#17 behavior.
          score: "score" in opts ? opts.score : 80,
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
      expect.objectContaining({ jobId: expect.stringContaining("slack_org-1_") }),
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

  // Impact-3 — single source of truth: when RepoChangeEvent rows exist
  // for the matched repo, codeLastChangedAt is derived from the most
  // recent event's authoredAt, not from File.lastCommitDate. This is
  // the fix for the cc_api regression where the new event-driven state
  // (DocFreshnessState.state) flipped to drifting/stale but the legacy
  // FreshnessScore.score stayed `fresh` because per-file `lastCommitDate`
  // wasn't updated by the webhook → ingestion path.
  describe("Impact-3 — event-driven codeLastChangedAt overrides per-file date", () => {
    it("event authoredAt overrides per-file lastCommitDate when both exist", async () => {
      const docDate = new Date("2024-06-01T00:00:00Z");
      const oldFileDate = new Date("2024-06-02T00:00:00Z"); // 1 day after doc
      const newEventDate = new Date("2024-08-01T00:00:00Z"); // 61 days after doc → stale
      (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        makePage({ lastUpdatedAt: docDate, codeDate: oldFileDate }),
      ]);
      setMatchStatus(prisma, "auto_linked");
      (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          id: "evt-new",
          authoredAt: newEventDate,
          commitKind: null,
          commitHeadline: "add ping endpoint",
          authorLogin: "alice",
          fileSignals: [{ weight: 1.0, category: "api" }],
        },
      ]);

      await process(makeJob({ orgId: "org-1" }));

      // codeLastChangedAt = newEventDate (61 days after doc), so the legacy
      // score path computes staleDays = 61 → stale, NOT staleDays = 1 → fresh.
      expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            score: "stale",
            staleDays: 61,
            codeLastChangedAt: newEventDate,
          }),
        }),
      );
    });

    it("falls back to per-file lastCommitDate when no relevant events exist (back-compat)", async () => {
      const docDate = new Date("2024-06-01T00:00:00Z");
      const fileDate = new Date("2024-08-01T00:00:00Z");
      (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        makePage({ lastUpdatedAt: docDate, codeDate: fileDate }),
      ]);
      setMatchStatus(prisma, "auto_linked");
      // Empty repoChangeEvent — legacy file-driven path is the only signal.
      (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("legacy summary");

      await process(makeJob({ orgId: "org-1" }));

      expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            score: "stale",
            codeLastChangedAt: fileDate,
          }),
        }),
      );
    });

    it("events filtered out by relevance threshold do NOT override the file date", async () => {
      const docDate = new Date("2024-06-01T00:00:00Z");
      const fileDate = new Date("2024-06-02T00:00:00Z"); // fresh
      const eventDate = new Date("2024-08-01T00:00:00Z"); // would-be stale
      (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        makePage({ lastUpdatedAt: docDate, codeDate: fileDate }),
      ]);
      setMatchStatus(prisma, "auto_linked");
      // Event has weight 0.1 — below the default 0.4 relevance threshold —
      // so it's filtered out by relevantEvents.filter(weight ≥ threshold).
      // codeLastChangedAt should fall back to the file date.
      (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          id: "evt-irrelevant",
          authoredAt: eventDate,
          commitKind: null,
          commitHeadline: "ci: lint",
          authorLogin: "ci",
          fileSignals: [{ weight: 0.1, category: "ci" }],
        },
      ]);

      await process(makeJob({ orgId: "org-1" }));

      expect(prisma.freshnessScore.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            codeLastChangedAt: fileDate, // NOT eventDate
            score: "fresh",
          }),
        }),
      );
    });

    // Impact-3 regression guard — the cc_api bug. Pre-fix, the two
    // freshness tables silently disagreed: DocFreshnessState would flip
    // to drifting/stale via the event-driven path, while FreshnessScore
    // stayed `fresh` because per-file `File.lastCommitDate` wasn't
    // updated. With the fix, both must agree.
    it("FreshnessScore.score and DocFreshnessState.state agree when events are the load-bearing signal", async () => {
      const docDate = new Date("2024-06-01T00:00:00Z");
      const oldFileDate = new Date("2024-06-02T00:00:00Z"); // would imply fresh
      const newEventDate = new Date("2024-08-01T00:00:00Z"); // 61 days → stale
      (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        makePage({ lastUpdatedAt: docDate, codeDate: oldFileDate }),
      ]);
      setMatchStatus(prisma, "auto_linked");
      (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          id: "evt-cc-api",
          authoredAt: newEventDate,
          commitKind: null,
          commitHeadline: "add /api/test/ping endpoint",
          authorLogin: "ozinkovskyi",
          fileSignals: [{ weight: 1.0, category: "api" }],
        },
      ]);
      (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("cc_api churn");

      await process(makeJob({ orgId: "org-1" }));

      // Legacy table: score=stale per the event date.
      const scoreCall = (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(scoreCall.data.score).toBe("stale");

      // New event-driven table: state=stale per decideFreshnessFromEvents.
      const stateCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(stateCall.create.state).toBe("stale");
      expect(stateCall.update.state).toBe("stale");

      // Hard invariant: the two surfaces must point at the same code date.
      expect(scoreCall.data.codeLastChangedAt).toEqual(newEventDate);
    });

    // Spec-only matches have no RepoChangeEvent — relevantEvents is empty.
    // The Impact-3 fix guards on `relevantEvents.length > 0`, so spec-only
    // matches must still hit the legacy file-date / spec-date path
    // unchanged. This is the back-compat assertion.
    it("spec-only match (no repoId, no events) preserves spec-driven staleDays", async () => {
      const docDate = new Date("2024-01-01T00:00:00Z");
      const specChangedAt = new Date("2024-02-15T00:00:00Z"); // 45 days → stale
      (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        makePage({ id: "page-spec-only", lastUpdatedAt: docDate, codeDate: null }),
      ]);
      setMatchStatus(prisma, "auto_linked", { repoId: null, specId: "spec-1" });
      (prisma.spec.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
        lastModifiedAt: specChangedAt,
      });
      // Critically: no RepoChangeEvent rows (mock returns empty by default
      // for this prisma fixture). The Impact-3 fix's `relevantEvents.length > 0`
      // guard means we should NOT touch codeLastChangedAt — and since
      // codeLastChangedAt was null to begin with (no linked files), the
      // legacy fallback uses specLastChangedAt instead.
      (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("spec churn");

      await process(makeJob({ orgId: "org-1" }));

      const scoreCall = (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      // Stale is driven by the spec date (45 days), not by any event.
      expect(scoreCall.data.score).toBe("stale");
      expect(scoreCall.data.codeLastChangedAt).toBeNull();
    });

    // Multi-event invariant: when several events pass the threshold,
    // codeLastChangedAt must equal the MOST RECENT one — not the first
    // returned, not the highest-weight one. `relevantEvents[0]` works
    // because the Prisma query sorts desc by authoredAt; the filter
    // preserves order. If a future refactor changes the sort or the
    // filter's iteration order, this test catches it.
    it("picks the most recent event's authoredAt when multiple events pass the threshold", async () => {
      const docDate = new Date("2024-06-01T00:00:00Z");
      const oldFileDate = new Date("2024-06-02T00:00:00Z");
      const middleEventDate = new Date("2024-07-01T00:00:00Z"); // 30 days
      const newestEventDate = new Date("2024-08-15T00:00:00Z"); // 75 days → stale
      const oldestEventDate = new Date("2024-06-15T00:00:00Z"); // 14 days

      (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        makePage({ lastUpdatedAt: docDate, codeDate: oldFileDate }),
      ]);
      setMatchStatus(prisma, "auto_linked");
      // Three events all above the relevance threshold. The Prisma query
      // returns them sorted desc by authoredAt — we mimic that here.
      (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          id: "evt-newest",
          authoredAt: newestEventDate,
          commitKind: null,
          commitHeadline: "feat: latest",
          authorLogin: "alice",
          fileSignals: [{ weight: 1.0, category: "api" }],
        },
        {
          id: "evt-middle",
          authoredAt: middleEventDate,
          commitKind: null,
          commitHeadline: "feat: middle",
          authorLogin: "bob",
          fileSignals: [{ weight: 0.8, category: "api" }],
        },
        {
          id: "evt-oldest",
          authoredAt: oldestEventDate,
          commitKind: null,
          commitHeadline: "feat: first",
          authorLogin: "carol",
          fileSignals: [{ weight: 1.0, category: "api" }],
        },
      ]);
      (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("multi-event churn");

      await process(makeJob({ orgId: "org-1" }));

      const scoreCall = (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      // Must equal the newest, not the highest-weight (which would be evt-oldest tied).
      expect(scoreCall.data.codeLastChangedAt).toEqual(newestEventDate);
      expect(scoreCall.data.score).toBe("stale");
      expect(scoreCall.data.staleDays).toBe(75);
    });

    // Mixed threshold: only the above-threshold subset participates in
    // picking the date. If the threshold filter accidentally drops the
    // newest event but keeps an older one, this test catches it.
    it("ignores newer events below the relevance threshold (picks newest ABOVE-threshold)", async () => {
      const docDate = new Date("2024-06-01T00:00:00Z");
      const oldFileDate = new Date("2024-06-02T00:00:00Z");
      // Newest event has low weight (ci/build category, default weight ~0.3)
      // → below the 0.4 default relevance threshold → filtered out.
      const newestIgnoredDate = new Date("2024-09-01T00:00:00Z"); // would be dead
      const relevantDate = new Date("2024-07-15T00:00:00Z"); // 44 days → stale

      (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        makePage({ lastUpdatedAt: docDate, codeDate: oldFileDate }),
      ]);
      setMatchStatus(prisma, "auto_linked");
      (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          id: "evt-newest-ci",
          authoredAt: newestIgnoredDate,
          commitKind: "ci",
          commitHeadline: "ci: bump lint",
          authorLogin: "bot",
          fileSignals: [{ weight: 0.1, category: "ci" }], // below threshold
        },
        {
          id: "evt-relevant",
          authoredAt: relevantDate,
          commitKind: null,
          commitHeadline: "feat: new endpoint",
          authorLogin: "alice",
          fileSignals: [{ weight: 1.0, category: "api" }],
        },
      ]);
      (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("relevant churn");

      await process(makeJob({ orgId: "org-1" }));

      const scoreCall = (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      // The newer CI event is filtered out; the older relevant event drives the date.
      expect(scoreCall.data.codeLastChangedAt).toEqual(relevantDate);
      expect(scoreCall.data.score).toBe("stale");
    });

    // The legacy file-date wins when it's MORE recent than any event —
    // back-compat for orgs that have file-level data but haven't fully
    // adopted event ingestion yet. Skip this path: post-fix, events
    // always win when present. Document the trade-off so a future
    // reviewer doesn't reinstate a max-of-the-two without thought.
    it("event date wins even when file date is more recent (events ARE the source of truth)", async () => {
      const docDate = new Date("2024-06-01T00:00:00Z");
      const newerFileDate = new Date("2024-09-01T00:00:00Z"); // 92 days → dead
      const olderEventDate = new Date("2024-07-01T00:00:00Z"); // 30 days → drifting
      (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        makePage({ lastUpdatedAt: docDate, codeDate: newerFileDate }),
      ]);
      setMatchStatus(prisma, "auto_linked");
      (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
        {
          id: "evt-older",
          authoredAt: olderEventDate,
          commitKind: null,
          commitHeadline: "feat: x",
          authorLogin: "alice",
          fileSignals: [{ weight: 1.0, category: "api" }],
        },
      ]);

      await process(makeJob({ orgId: "org-1" }));

      const scoreCall = (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      // Events win deterministically — single source of truth. If we
      // wanted "max of both", that would silently let a stale file row
      // override fresh event evidence (the cc_api bug in reverse).
      expect(scoreCall.data.codeLastChangedAt).toEqual(olderEventDate);
      expect(scoreCall.data.score).toBe("drifting");
    });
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

  // P1 incremental linking (2026-05-14): a targeted compute that comes
  // from ingest carries `advanceSyncStage: true`. It IS the refresh
  // chain's final stage and must finalize syncStage even though pageIds
  // are filtered.
  it("targeted compute WITH advanceSyncStage=true writes syncStage='done' (incremental refresh finalizes)", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-7", lastUpdatedAt: new Date("2024-06-01"), codeDate: new Date("2024-05-30") }),
    ]);
    setMatchStatus(prisma, "auto_linked");

    await process(makeJob({ orgId: "org-1", pageIds: ["page-7"], advanceSyncStage: true }));

    expect(prisma.confluenceConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1" },
        data: expect.objectContaining({ syncStage: "done" }),
      }),
    );
  });

  it("targeted compute WITH advanceSyncStage=true that throws still surfaces error in syncStage", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("simulated DB failure"),
    );

    await expect(
      process(makeJob({ orgId: "org-1", pageIds: ["page-7"], advanceSyncStage: true })),
    ).rejects.toThrow("simulated DB failure");

    expect(prisma.confluenceConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          syncStage: "done",
          syncError: "simulated DB failure",
        }),
      }),
    );
  });

  // P1 cancel (2026-05-14): parallel to linkDocsToCode's cancel suite.
  // Org-wide / advance-stage computes participate in cooperative
  // cancellation. Side-channel computes (pageIds without
  // advanceSyncStage) ignore syncCancelRequestedAt.
  it("org-wide compute cancelled mid-flight: flips syncStage='cancelled' and skips processing", async () => {
    // Use mockResolvedValueOnce — `clearAllMocks` resets call histories
    // but NOT mock implementations. mockResolvedValue would leak the
    // cancelled state into adjacent describe blocks.
    (prisma.confluenceConnection.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      syncCancelRequestedAt: new Date("2026-05-14T10:30:00Z"),
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.confluenceConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ syncStage: "cancelled" }),
      }),
    );
    expect(prisma.confluencePage.findMany).not.toHaveBeenCalled();
  });

  it("advanceSyncStage compute cancelled mid-flight: flips syncStage='cancelled' and skips processing", async () => {
    (prisma.confluenceConnection.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      syncCancelRequestedAt: new Date("2026-05-14T10:30:00Z"),
    });

    await process(makeJob({ orgId: "org-1", pageIds: ["page-7"], advanceSyncStage: true }));

    expect(prisma.confluenceConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ syncStage: "cancelled" }),
      }),
    );
    expect(prisma.confluencePage.findMany).not.toHaveBeenCalled();
  });

  it("side-channel compute (pageIds, NO advanceSyncStage) IGNORES syncCancelRequestedAt", async () => {
    // Critical: do NOT set findUnique.mockResolvedValueOnce here. The
    // side-channel code path is gated out by `(!pageIds || advanceSyncStage)`
    // BEFORE findUnique is called — a queued mockResolvedValueOnce would
    // never be consumed and would leak into the next describe block.
    // The "ignores cancel" invariant is observable through the side
    // effects (no syncStage=cancelled write + processing did happen).
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-7", lastUpdatedAt: new Date("2024-06-01"), codeDate: new Date("2024-05-30") }),
    ]);
    setMatchStatus(prisma, "auto_linked");

    await process(makeJob({ orgId: "org-1", pageIds: ["page-7"] }));

    // Did NOT write syncStage="cancelled".
    const updateCalls = (prisma.confluenceConnection.update as ReturnType<typeof vi.fn>).mock.calls;
    const cancelCall = updateCalls.find((c) => c[0]?.data?.syncStage === "cancelled");
    expect(cancelCall).toBeUndefined();
    // Did process the page (side channel ran normally).
    expect(prisma.confluencePage.findMany).toHaveBeenCalled();
    // Did NOT consult the cancel column (gated out before findUnique).
    expect(prisma.confluenceConnection.findUnique).not.toHaveBeenCalled();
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

  // K1 — Closes the legacy-vs-event two-table drift for evergreen docs.
  // Pre-fix, an evergreen doc with stale upstream still wrote
  // FreshnessScore.score=stale (legacy path ignored evergreen), while
  // DocFreshnessState.state=fresh (new path honored it). Same bug class
  // as Impact-3 fixed for code dates.
  it("K1 — FreshnessScore.score = 'fresh' when evergreen=true, even with stale-driving events", async () => {
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-cc-api",
        authoredAt: new Date(DOC_UPDATED.getTime() + 60 * 86400_000), // 60d → stale
        commitKind: null,
        commitHeadline: "feat: x",
        authorLogin: "alice",
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    (prisma.docSource.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({ evergreen: true });
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    await process(makeJob({ orgId: "org-1" }));

    // Legacy FreshnessScore: fresh (was stale before K1).
    const scoreCall = (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(scoreCall.data.score).toBe("fresh");
    expect(scoreCall.data.staleDays).toBe(0);

    // New DocFreshnessState: also fresh (already worked pre-K1).
    const stateCall = (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(stateCall.create.state).toBe("fresh");
  });

  // Post-Apply alignment fix — FreshnessScore.score is now derived from
  // DocFreshnessState.state, not from the calendar-bucket scoreFromStaleDays.
  // Pre-fix, an Apply on a prior proposal bumped confluencePage.lastUpdatedAt
  // to ~now. A new commit landing minutes later produced staleDays=0 → legacy
  // score="fresh", while the signal-aware new state correctly said drifting.
  // The dashboard read the legacy score and lied. These tests pin the new
  // single-source-of-truth contract: legacy score === new state.
  it("score mirrors new state when state=drifting even if staleDays would be 0 (post-Apply scenario)", async () => {
    const docDate = new Date("2026-05-21T22:00:00Z");
    // Code change very close to doc update — calendar says staleDays=0
    // (would have produced score="fresh" before the alignment fix).
    const codeDate = new Date("2026-05-21T22:30:00Z");
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-post-apply", lastUpdatedAt: docDate, codeDate }),
    ]);
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-post-apply",
        authoredAt: codeDate,
        commitKind: "feat",
        commitHeadline: "feat: priority field",
        authorLogin: "alice",
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    // Override the default echo: simulate the signal-aware decision
    // returning drifting despite the same-day calendar.
    (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: "dfs-post-apply",
      state: "drifting",
      evidenceEventIds: ["evt-post-apply"],
      evidenceSignalIds: [],
    });
    setMatchStatus(prisma, "auto_linked");

    await process(makeJob({ orgId: "org-1" }));

    const scoreCall = (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(scoreCall.data.score).toBe("drifting");
    // staleDays stays calendar-derived for tooltip-style "X days behind"
    // surfaces — only `score` (the severity bucket) moves to the new state.
    expect(scoreCall.data.staleDays).toBe(0);
  });

  it("score mirrors new state when state=stale (even if calendar-bucket would say drifting)", async () => {
    const docDate = new Date("2026-04-01T00:00:00Z");
    // 45 days drift → calendar bucket would put this at "stale" anyway,
    // but we force the new state to "stale" via the upsert override and
    // assert the score follows the new state, not the calendar.
    const codeDate = new Date("2026-05-16T00:00:00Z");
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-stale-mirror", lastUpdatedAt: docDate, codeDate }),
    ]);
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-stale-mirror",
        authoredAt: codeDate,
        commitKind: "feat",
        commitHeadline: "feat: big",
        authorLogin: "alice",
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: "dfs-stale-mirror",
      state: "stale",
      evidenceEventIds: ["evt-stale-mirror"],
      evidenceSignalIds: [],
    });
    setMatchStatus(prisma, "auto_linked");
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("summary");

    await process(makeJob({ orgId: "org-1" }));

    const scoreCall = (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(scoreCall.data.score).toBe("stale");
  });

  it("K1 — evergreen=false (default) preserves stale score (no regression on non-evergreen docs)", async () => {
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-1",
        authoredAt: new Date(DOC_UPDATED.getTime() + 60 * 86400_000),
        commitKind: null,
        commitHeadline: "feat: x",
        authorLogin: "alice",
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    // evergreen=false is the default; assert explicitly to lock the contract.
    (prisma.docSource.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({ evergreen: false });
    (prisma.organizationSettings.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("non-evergreen churn");

    await process(makeJob({ orgId: "org-1" }));

    const scoreCall = (prisma.freshnessScore.create as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(scoreCall.data.score).toBe("stale");
    expect(scoreCall.data.staleDays).toBe(60);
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

// F3 (B2) — drafter trigger wire-up. computeFreshness enqueues a drafter
// job onto llmQueue on ANY new drift transition (drifting OR stale), and
// re-enqueues on drifting→stale escalation of an already-open proposal.
// already_open repeats at the same drift level must NOT enqueue.
describe("computeFreshness — F3 drafter trigger (B2)", () => {
  let prisma: ReturnType<typeof makePrisma>;

  const DOC_UPDATED = new Date("2026-04-01T00:00:00Z");

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
    // Default: trusted match, page exists.
    setMatchStatus(prisma, "auto_linked");
  });

  function seedStaleTransition(): void {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({
        id: "page-stale",
        docSourceId: "ds-stale",
        lastUpdatedAt: DOC_UPDATED,
        codeDate: new Date(DOC_UPDATED.getTime() + 60 * 86400_000),
      }),
    ]);
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-stale-1",
        authoredAt: new Date(DOC_UPDATED.getTime() + 60 * 86400_000),
        commitKind: "feat",
        commitHeadline: "feat: rename endpoint",
        authorLogin: "alice",
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    // persistDocFreshness will return state=stale (60 days drift > 30d threshold).
    (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "dfs-stale",
      state: "stale",
      evidenceEventIds: ["evt-stale-1"],
      evidenceSignalIds: [],
    });
    // maybeCreateProposal needs match.status to pass the trust gate.
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "auto_linked",
    });
    // No existing open proposal → maybeCreateProposal creates one.
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.docUpdateProposal.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "prop-stale-1",
      orgId: "org-1",
      matchId: "match-1",
      status: "open",
    });
  }

  it("enqueues GENERATE_DOC_UPDATE_DRAFT when a proposal is created on a → stale transition", async () => {
    seedStaleTransition();
    (callClaude as ReturnType<typeof vi.fn>).mockResolvedValue("a summary");

    await process(makeJob({ orgId: "org-1" }));

    expect(mockLlmQueueAdd).toHaveBeenCalledWith(
      "generate-doc-update-draft",
      expect.objectContaining({
        orgId: "org-1",
        proposalId: "prop-stale-1",
      }),
      expect.objectContaining({ jobId: "genDraft_org-1_prop-stale-1" }),
    );
  });

  it("enqueues GENERATE_DOC_UPDATE_DRAFT when a proposal is created on a → drifting transition", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({
        id: "page-drifting",
        docSourceId: "ds-drifting",
        lastUpdatedAt: DOC_UPDATED,
        // 14d drift → drifting per shared FRESHNESS.DRIFTING_MAX_DAYS=30
        codeDate: new Date(DOC_UPDATED.getTime() + 14 * 86400_000),
      }),
    ]);
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-drift-1",
        authoredAt: new Date(DOC_UPDATED.getTime() + 14 * 86400_000),
        commitKind: "feat",
        commitHeadline: "feat: small change",
        authorLogin: "alice",
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "dfs-drift",
      state: "drifting",
      evidenceEventIds: ["evt-drift-1"],
      evidenceSignalIds: [],
    });
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "auto_linked",
    });
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.docUpdateProposal.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "prop-drift-1",
      orgId: "org-1",
      matchId: "match-1",
      status: "open",
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(mockLlmQueueAdd).toHaveBeenCalledWith(
      "generate-doc-update-draft",
      expect.objectContaining({
        orgId: "org-1",
        proposalId: "prop-drift-1",
      }),
      expect.objectContaining({ jobId: "genDraft_org-1_prop-drift-1" }),
    );
  });

  it("escalates drifting→stale on an already-open proposal: clears draft, updates triggeringState, re-fires drafter", async () => {
    seedStaleTransition();
    // Override: existing open proposal at triggeringState=drifting with a
    // previously-written drafting-tier draft. maybeCreateProposal returns
    // reason="already_open" with this row as `existing`.
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "prop-drift-existing",
      status: "open",
      triggeringState: "drifting",
      draftedAt: new Date("2026-05-21T20:00:00Z"),
      draftBody: "old drifting-tier body",
      draftBodyHash: "hash-old",
      draftError: null,
      relatedCommits: null,
    });

    await process(makeJob({ orgId: "org-1" }));

    // 1) Proposal escalation update: triggeringState bumped + draft cleared.
    expect(prisma.docUpdateProposal.update).toHaveBeenCalledWith({
      where: { id: "prop-drift-existing" },
      data: {
        triggeringState: "stale",
        draftBody: null,
        draftBodyHash: null,
        draftedAt: null,
        draftError: null,
        draftSignalIds: [],
        draftEventIds: [],
        draftModel: null,
      },
    });
    // 2) Drafter re-enqueued for the same proposal id.
    expect(mockLlmQueueAdd).toHaveBeenCalledWith(
      "generate-doc-update-draft",
      expect.objectContaining({
        orgId: "org-1",
        proposalId: "prop-drift-existing",
      }),
      expect.objectContaining({ jobId: "genDraft_org-1_prop-drift-existing" }),
    );
    // 3) No new proposal was created.
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
  });

  it("does NOT escalate stale→stale on an already-open stale proposal (idempotent)", async () => {
    seedStaleTransition();
    // Same drift level — already_open dedup, no escalation.
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "prop-stale-existing",
      status: "open",
      triggeringState: "stale",
      draftedAt: new Date("2026-05-21T20:00:00Z"),
      relatedCommits: null,
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.docUpdateProposal.update).not.toHaveBeenCalled();
    const drafterCalls = mockLlmQueueAdd.mock.calls.filter(
      (c) => c[0] === "generate-doc-update-draft",
    );
    expect(drafterCalls).toHaveLength(0);
  });

  it("does NOT enqueue when an open proposal already exists (already_open dedup)", async () => {
    seedStaleTransition();
    // Existing open proposal triggers already_open dedup, returns reason !== "created".
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "prop-existing",
      status: "open",
      triggeringState: "stale",
      relatedCommits: null,
    });

    await process(makeJob({ orgId: "org-1" }));

    const drafterCalls = mockLlmQueueAdd.mock.calls.filter(
      (c) => c[0] === "generate-doc-update-draft",
    );
    expect(drafterCalls).toHaveLength(0);
  });

  it("enqueue failures do NOT fail the freshness write (drafter is downstream)", async () => {
    seedStaleTransition();
    mockLlmQueueAdd.mockRejectedValueOnce(new Error("Redis unavailable"));

    // Should not throw — the freshness state was already persisted by the
    // time the drafter enqueue is attempted. The catch in computeFreshness
    // logs + swallows.
    await expect(process(makeJob({ orgId: "org-1" }))).resolves.not.toThrow();
    expect(mockLlmQueueAdd).toHaveBeenCalledTimes(1);
    // FreshnessScore was still created.
    expect(prisma.freshnessScore.create).toHaveBeenCalled();
  });

  it("payload contains orgId + proposalId + parentRequestId, nothing else (no body content in queue payload)", async () => {
    seedStaleTransition();

    await process(makeJob({ orgId: "org-1" }));

    const call = mockLlmQueueAdd.mock.calls.find((c) => c[0] === "generate-doc-update-draft");
    expect(call).toBeDefined();
    const payload = call![1] as Record<string, unknown>;
    // ATL-046 — parentRequestId is injected by the enqueue() wrapper.
    // The invariant is "no doc body content" — parentRequestId is metadata.
    expect(Object.keys(payload).sort()).toEqual(["orgId", "parentRequestId", "proposalId"]);
  });
});

// Win #17 — pre-drafter low-signal gate. When relevantEvents.length <= 1 AND
// matchScore < 50, skip the drafter enqueue and set draftError="low-signal"
// directly on the proposal. Otherwise enqueue normally.
describe("computeFreshness — Win #17 low-signal drafter gate", () => {
  let prisma: ReturnType<typeof makePrisma>;
  const DOC_UPDATED = new Date("2026-04-01T00:00:00Z");

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
  });

  function seedSingleEventStaleTransition(opts: { matchScore?: number | null } = {}): void {
    setMatchStatus(prisma, "auto_linked", { score: opts.matchScore ?? 80 });
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({
        id: "page-low",
        docSourceId: "ds-low",
        lastUpdatedAt: DOC_UPDATED,
        codeDate: new Date(DOC_UPDATED.getTime() + 60 * 86400_000),
      }),
    ]);
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-1",
        authoredAt: new Date(DOC_UPDATED.getTime() + 60 * 86400_000),
        commitKind: "feat",
        commitHeadline: "feat: minor change",
        authorLogin: "alice",
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "dfs-1",
      state: "stale",
      evidenceEventIds: ["evt-1"],
      evidenceSignalIds: [],
    });
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "auto_linked",
    });
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.docUpdateProposal.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "prop-low-1",
      orgId: "org-1",
      matchId: "match-1",
      status: "open",
    });
  }

  it("Branch A: SKIPS drafter enqueue and writes draftError='low-signal' when ≤1 event AND matchScore<50", async () => {
    seedSingleEventStaleTransition({ matchScore: 49 });

    await process(makeJob({ orgId: "org-1" }));

    const drafterCalls = mockLlmQueueAdd.mock.calls.filter(
      (c) => c[0] === "generate-doc-update-draft",
    );
    expect(drafterCalls).toHaveLength(0);

    expect(prisma.docUpdateProposal.update).toHaveBeenCalledWith({
      where: { id: "prop-low-1" },
      data: { draftError: "low-signal" },
    });
  });

  it("Branch A: STILL enqueues drafter when matchScore is exactly 50 (boundary)", async () => {
    seedSingleEventStaleTransition({ matchScore: 50 });

    await process(makeJob({ orgId: "org-1" }));

    expect(mockLlmQueueAdd).toHaveBeenCalledWith(
      "generate-doc-update-draft",
      expect.objectContaining({ orgId: "org-1", proposalId: "prop-low-1" }),
      expect.objectContaining({ jobId: "genDraft_org-1_prop-low-1" }),
    );
  });

  it("Branch A: STILL enqueues drafter when relevantEvents.length=2 (event count above gate)", async () => {
    setMatchStatus(prisma, "auto_linked", { score: 30 });
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({
        id: "page-multi",
        docSourceId: "ds-multi",
        lastUpdatedAt: DOC_UPDATED,
        codeDate: new Date(DOC_UPDATED.getTime() + 60 * 86400_000),
      }),
    ]);
    (prisma.repoChangeEvent.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: "evt-a",
        authoredAt: new Date(DOC_UPDATED.getTime() + 60 * 86400_000),
        commitKind: "feat",
        commitHeadline: "feat: change A",
        authorLogin: "alice",
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
      {
        id: "evt-b",
        authoredAt: new Date(DOC_UPDATED.getTime() + 50 * 86400_000),
        commitKind: "feat",
        commitHeadline: "feat: change B",
        authorLogin: "bob",
        fileSignals: [{ weight: 1.0, category: "api" }],
      },
    ]);
    (prisma.docFreshnessState.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "dfs-multi",
      state: "stale",
      evidenceEventIds: ["evt-a", "evt-b"],
      evidenceSignalIds: [],
    });
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "auto_linked",
    });
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.docUpdateProposal.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "prop-multi-1",
      orgId: "org-1",
      matchId: "match-1",
      status: "open",
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(mockLlmQueueAdd).toHaveBeenCalledWith(
      "generate-doc-update-draft",
      expect.objectContaining({ orgId: "org-1", proposalId: "prop-multi-1" }),
      expect.objectContaining({ jobId: "genDraft_org-1_prop-multi-1" }),
    );
  });

  it("Branch B: escalation gate folds draftError='low-signal' into the clear-update when signal weak, skips enqueue", async () => {
    // Escalation: existing drifting proposal escalates to stale, but the
    // signal is still weak — gate trips, no drafter enqueue.
    seedSingleEventStaleTransition({ matchScore: 49 });
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "prop-escalating",
      status: "open",
      triggeringState: "drifting",
      draftedAt: new Date("2026-05-21T20:00:00Z"),
      draftBody: "old drifting-tier body",
      draftBodyHash: "hash-old",
      draftError: null,
      relatedCommits: null,
    });

    await process(makeJob({ orgId: "org-1" }));

    // The clear-and-set update includes draftError="low-signal".
    expect(prisma.docUpdateProposal.update).toHaveBeenCalledWith({
      where: { id: "prop-escalating" },
      data: {
        triggeringState: "stale",
        draftBody: null,
        draftBodyHash: null,
        draftedAt: null,
        draftError: "low-signal",
        draftSignalIds: [],
        draftEventIds: [],
        draftModel: null,
      },
    });
    const drafterCalls = mockLlmQueueAdd.mock.calls.filter(
      (c) => c[0] === "generate-doc-update-draft",
    );
    expect(drafterCalls).toHaveLength(0);
  });

  it("Branch B: escalation with strong matchScore enqueues drafter (gate does NOT trip)", async () => {
    seedSingleEventStaleTransition({ matchScore: 75 });
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "prop-escalating-strong",
      status: "open",
      triggeringState: "drifting",
      draftedAt: new Date("2026-05-21T20:00:00Z"),
      draftBody: "old drifting-tier body",
      draftBodyHash: "hash-old",
      draftError: null,
      relatedCommits: null,
    });

    await process(makeJob({ orgId: "org-1" }));

    // The clear-and-set update has draftError=null (cleared).
    expect(prisma.docUpdateProposal.update).toHaveBeenCalledWith({
      where: { id: "prop-escalating-strong" },
      data: {
        triggeringState: "stale",
        draftBody: null,
        draftBodyHash: null,
        draftedAt: null,
        draftError: null,
        draftSignalIds: [],
        draftEventIds: [],
        draftModel: null,
      },
    });
    expect(mockLlmQueueAdd).toHaveBeenCalledWith(
      "generate-doc-update-draft",
      expect.objectContaining({ orgId: "org-1", proposalId: "prop-escalating-strong" }),
      expect.objectContaining({ jobId: "genDraft_org-1_prop-escalating-strong" }),
    );
  });
});

describe("computeFreshness — trust-gate skip events (observability)", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = makePrisma();
  });

  it("records NO_TRUSTED_MATCH when match is needs_review", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-skip-trust" }),
    ]);
    setMatchStatus(prisma, "needs_review");

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessSkipEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          orgId: "org-1",
          reason: "NO_TRUSTED_MATCH",
          pageId: "page-skip-trust",
        }),
      }),
    );
  });

  it("records NO_DOC_SOURCE when page has no docSource", async () => {
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-no-ds", docSourceId: null }),
    ]);
    // No match lookup happens (docSourceId is null), so the trust gate fires
    // NO_DOC_SOURCE rather than NO_TRUSTED_MATCH.

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessSkipEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          reason: "NO_DOC_SOURCE",
          pageId: "page-no-ds",
        }),
      }),
    );
  });

  it("records MATCH_UNTRUSTED_MID_COMPUTE when the match becomes untrusted between trust-gate and maybeCreateProposal", async () => {
    // Outer trust gate uses docCodeMatch.findFirst → auto_linked, passes.
    // maybeCreateProposal does its own findUnique → reviewer rejected/deferred
    // the match in the gap → reason="untrusted" → skip fires.
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-race", lastUpdatedAt: new Date("2024-01-01T00:00:00Z"), codeDate: new Date("2024-02-15T00:00:00Z") }),
    ]);
    setMatchStatus(prisma, "auto_linked");
    // The race: findUnique inside maybeCreateProposal sees a non-eligible status.
    // Scoped to a single call (Once) so the override doesn't leak into the
    // next test — vi.clearAllMocks only clears call history, not implementations.
    (prisma.docCodeMatch.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: "needs_review",
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessSkipEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          reason: "MATCH_UNTRUSTED_MID_COMPUTE",
          pageId: "page-race",
        }),
      }),
    );
    // Proposal must NOT be created on the untrusted path.
    expect(prisma.docUpdateProposal.create).not.toHaveBeenCalled();
  });

  it("does NOT record a skip when a proposal is created on stale transition", async () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-02-15T00:00:00Z"); // 45 days → stale
    (prisma.confluencePage.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      makePage({ id: "page-fires", lastUpdatedAt: docDate, codeDate }),
    ]);
    setMatchStatus(prisma, "auto_linked");
    // Make persistDocFreshnessFromDecision report fresh→stale transition so
    // maybeCreateProposal returns reason="created".
    (prisma.docFreshnessState.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      state: "fresh",
    });
    (prisma.docUpdateProposal.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (prisma.docUpdateProposal.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "prop-1",
    });

    await process(makeJob({ orgId: "org-1" }));

    expect(prisma.freshnessSkipEvent.create).not.toHaveBeenCalled();
  });
});
