import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn() },
  freshnessScore: { groupBy: vi.fn(), findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
  docFreshnessState: { count: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
  // S4.1 — append-only state transition log queried alongside DocFreshnessState
  // so the dashboard can show "stale since 3d ago".
  docFreshnessStateTransition: { findMany: vi.fn().mockResolvedValue([]) },
  docCodeMatch: { findMany: vi.fn() },
  docCodeRef: { findMany: vi.fn() },
  docGeneration: { findMany: vi.fn() },
  confluencePage: { findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
  confluenceSpace: { findMany: vi.fn().mockResolvedValue([]) },
  coverageGapDismissal: {
    findMany: vi.fn().mockResolvedValue([]),
    upsert: vi.fn().mockResolvedValue({ id: "dis-1" }),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  repository: { findMany: vi.fn(), findFirst: vi.fn() },
  file: { findMany: vi.fn() },
  serviceNode: { findMany: vi.fn(), findFirst: vi.fn() },
  serviceEdge: { findMany: vi.fn() },
  trailEvent: { findMany: vi.fn(), findFirst: vi.fn() },
  slackConnection: { upsert: vi.fn(), findFirst: vi.fn() },
  champion: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
  gitHubConnection: { findFirst: vi.fn(), findUnique: vi.fn(), upsert: vi.fn() },
  // S3.2 — already_running dedup checks for an active org-scoped syncJob
  // before enqueueing a new INGEST_REPOS. Default mock returns null
  // (no active sync) so the new dedup branch stays dormant in baseline
  // tests; the S3.2 case overrides this to return an active job.
  syncJob: {
    findFirst: vi.fn().mockResolvedValue(null),
    // The route now creates a syncJob row before enqueueing
    // INGEST_REPOS so the worker can update progress and the
    // FreshnessPage stepper actually moves. Default returns a
    // stable id; per-test cases can override.
    create: vi.fn().mockResolvedValue({ id: "new-sync-job-id" }),
  },
  confluenceConnection: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  // P1.4d — evidence-resolution reads on the freshness detail endpoint.
  repoChangeEvent: { findMany: vi.fn().mockResolvedValue([]) },
  specChangeSignal: { findMany: vi.fn().mockResolvedValue([]) },
  // S5 — open-proposal lookup feeds the `hasOpenProposal` flag on each
  // freshness row so the dashboard can promote a stale-bucket Fresh badge
  // to Drifting. Default: no open proposals.
  docUpdateProposal: { findMany: vi.fn().mockResolvedValue([]) },
  // P3.A.2 — evergreen flag fetched alongside freshness detail.
  docSource: { findUnique: vi.fn().mockResolvedValue({ id: "ds-1", evergreen: false }) },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

// S1.1 — mock the queue-service singletons so we can assert which jobs
// the route enqueues. The vi.mock above for bullmq spawns a fresh
// mock per `new Queue(...)`, which isn't introspectable from the test;
// mocking the service layer lets us pin one `add` mock per queue.
const queueMocks = vi.hoisted(() => ({
  confluenceQueueAdd: vi.fn(),
  githubQueueAdd: vi.fn(),
  freshnessQueueAdd: vi.fn(),
}));
vi.mock("../../services/queue.service.js", () => ({
  confluenceQueue: { add: queueMocks.confluenceQueueAdd, close: vi.fn() },
  githubQueue: { add: queueMocks.githubQueueAdd, close: vi.fn() },
  llmQueue: { add: vi.fn(), close: vi.fn() },
  webhookQueue: { add: vi.fn(), close: vi.fn() },
  freshnessQueue: { add: queueMocks.freshnessQueueAdd, close: vi.fn() },
  // No-op in tests — corruption guard is exercised by its own
  // unit tests at services/queue.service.test.ts.
  validateIngestReposPayload: vi.fn(),
}));

const redisMock = vi.hoisted(() => ({ set: vi.fn(), get: vi.fn(), del: vi.fn(), quit: vi.fn() }));
vi.mock("ioredis", () => ({
  default: vi.fn(() => redisMock),
  Redis: vi.fn(() => redisMock),
}));

import { buildTestServer } from "../helpers/testServer.js";

const MOCK_USER_ID = "user_test123";
const MOCK_ORG = {
  id: "org-1",
  name: "Acme Corp",
  clerkOrgId: null,
  createdByClerkUserId: MOCK_USER_ID,
  createdAt: new Date(),
  updatedAt: new Date(),
};

function setupAuth() {
  mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
  mockPrisma.docFreshnessState.count.mockResolvedValue(0);
  mockPrisma.docFreshnessState.findMany.mockResolvedValue([]);
  mockPrisma.docFreshnessState.findUnique.mockResolvedValue(null);
  mockPrisma.docFreshnessStateTransition.findMany.mockResolvedValue([]);
  mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);
  mockPrisma.docCodeRef.findMany.mockResolvedValue([]);
  mockPrisma.docGeneration.findMany.mockResolvedValue([]);
  mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);
}

describe("GET /api/v1/freshness/summary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/summary" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns summary counts", async () => {
    mockPrisma.freshnessScore.groupBy.mockResolvedValue([
      { score: "fresh", _count: { id: 10 } },
      { score: "stale", _count: { id: 3 } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/summary" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.fresh).toBe(10);
    expect(body.stale).toBe(3);
    expect(body.drifting).toBe(0);
    expect(body.dead).toBe(0);
    await app.close();
  });

  it("includes unknown count from DocFreshnessState", async () => {
    mockPrisma.freshnessScore.groupBy.mockResolvedValue([
      { score: "fresh", _count: { id: 5 } },
    ]);
    mockPrisma.docFreshnessState.count.mockResolvedValue(7);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/summary" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.unknown).toBe(7);
    expect(mockPrisma.docFreshnessState.count).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ state: "unknown" }) })
    );
    await app.close();
  });
});

describe("GET /api/v1/freshness/pages", () => {
  const fakeScore = {
    id: "fs-1",
    pageId: "page-1",
    score: "stale",
    staleDays: 45,
    computedAt: new Date("2024-06-01T00:00:00Z"),
    docLastUpdatedAt: new Date("2024-01-01T00:00:00Z"),
    codeLastChangedAt: new Date("2024-02-15T00:00:00Z"),
    page: {
      title: "My Page",
      confluencePageId: "cf-1",
      status: "current",
      docSourceId: "ds-1",
      space: { key: "SVC", name: "Service Docs" },
      docCodeRefs: [],
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
  });

  it("returns paginated freshness data", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
    mockPrisma.freshnessScore.count.mockResolvedValue(1);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].score).toBe("stale");
    expect(body.items[0].pageTitle).toBe("My Page");
    expect(body.total).toBe(1);
    expect(body.hasMore).toBe(false);
    await app.close();
  });

  it("filters by score query param", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([]);
    mockPrisma.freshnessScore.count.mockResolvedValue(0);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/freshness/pages?score=dead" });

    expect(mockPrisma.freshnessScore.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ score: "dead" }),
      })
    );
    await app.close();
  });

  it("returns 400 for invalid score filter", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages?score=invalid" });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("exposes state+reason for each item from DocFreshnessState", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
    mockPrisma.freshnessScore.count.mockResolvedValue(1);
    mockPrisma.docFreshnessState.findMany.mockResolvedValue([
      { docSourceId: "ds-1", state: "drifting", reason: "repo changed 12 days after doc" },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.items[0].state).toBe("drifting");
    expect(body.items[0].reason).toContain("repo");
    await app.close();
  });

  it("returns null state when DocFreshnessState row is missing (untrusted match)", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
    mockPrisma.freshnessScore.count.mockResolvedValue(1);
    mockPrisma.docFreshnessState.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    const body = JSON.parse(res.body);
    expect(body.items[0].state).toBeNull();
    expect(body.items[0].reason).toBeNull();
    await app.close();
  });

  // M7 — when a doc's match is in an untrusted status (needs_review/rejected/deferred),
  // computeDocFreshness writes a DocFreshnessState row with state="unknown" rather than
  // skipping it. The route must surface that "unknown" verbatim AND must not attach a
  // repoName (the trust gate filters needs_review/rejected/deferred/unmapped out of the
  // repo-badge derivation). Failure mode this guards against: a needs_review match
  // leaking through with a repo badge would mislead the user into believing the link
  // was confirmed.
  it("M7 — returns state='unknown' and no repoName for an untrusted match (still exposes matchId)", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
    mockPrisma.freshnessScore.count.mockResolvedValue(1);
    mockPrisma.docFreshnessState.findMany.mockResolvedValue([
      { docSourceId: "ds-1", state: "unknown", reason: "match status not trusted" },
    ]);
    // The route now fetches all matches (any status) so the panel can be opened on
    // needs_review rows. The trust gate is enforced in-memory: only auto_linked/confirmed
    // surface a repoName.
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([
      { id: "match-untrusted", docSourceId: "ds-1", status: "needs_review", repo: { name: "acme/api" } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.items[0].state).toBe("unknown");
    expect(body.items[0].reason).toBe("match status not trusted");
    expect(body.items[0].repoName).toBeNull();
    // matchId is still exposed so the UI can navigate to /api/v1/matches/:id/evidence.
    expect(body.items[0].matchId).toBe("match-untrusted");
    // matchStatus is exposed verbatim so the frontend can derive review state from it.
    expect(body.items[0].matchStatus).toBe("needs_review");
    await app.close();
  });

  // S5 — `hasOpenProposal` lets the dashboard never show "Fresh" on a
  // page that has an unresolved DocUpdateProposal. Backend computes it
  // once per request from a batched docUpdateProposal lookup.
  it("S5 — hasOpenProposal is true when the page has at least one OPEN proposal", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
    mockPrisma.freshnessScore.count.mockResolvedValue(1);
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([
      { match: { docSourceId: "ds-1" } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.items[0].hasOpenProposal).toBe(true);
    // Query filters by status="open" so dismissed/applied proposals can't
    // re-trigger the badge override.
    expect(mockPrisma.docUpdateProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "open" }),
      }),
    );
    await app.close();
  });

  it("S5 — hasOpenProposal is false when no proposals are open for the page", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
    mockPrisma.freshnessScore.count.mockResolvedValue(1);
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    const body = JSON.parse(res.body);
    expect(body.items[0].hasOpenProposal).toBe(false);
    await app.close();
  });

  it("S5 — hasOpenProposal is false when only dismissed proposals exist for the page", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
    mockPrisma.freshnessScore.count.mockResolvedValue(1);
    // The route filters by status="open" — dismissed proposals never reach
    // the result set. Returning an empty array here simulates the post-filter
    // result the route would actually see.
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    const body = JSON.parse(res.body);
    expect(body.items[0].hasOpenProposal).toBe(false);
    await app.close();
  });

  // T3 — auto_linked/confirmed matches expose both matchId and repoName. The matchId
  // is the load-bearing field the freshness UI uses to fetch evidence on row expand.
  it("T3 — exposes matchId, matchStatus, and repoName for display-trusted (confirmed) matches", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
    mockPrisma.freshnessScore.count.mockResolvedValue(1);
    mockPrisma.docFreshnessState.findMany.mockResolvedValue([
      { docSourceId: "ds-1", state: "fresh", reason: null },
    ]);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([
      { id: "match-trusted", docSourceId: "ds-1", status: "confirmed", repo: { name: "acme/api" } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    const body = JSON.parse(res.body);
    expect(body.items[0].matchId).toBe("match-trusted");
    expect(body.items[0].matchStatus).toBe("confirmed");
    expect(body.items[0].repoName).toBe("acme/api");
    await app.close();
  });

  it("withholds the repo badge from auto_linked matches (still pending human Confirm — per DISPLAY_TRUSTED_STATUSES)", async () => {
    // The pages endpoint exposes matchId so the evidence drawer can
    // open, but doesn't surface the repo name until the reviewer has
    // ratified the match. Auto_linked is the engine's guess, not a
    // ratified link.
    mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
    mockPrisma.freshnessScore.count.mockResolvedValue(1);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([
      { id: "match-pending", docSourceId: "ds-1", status: "auto_linked", repo: { name: "acme/api" } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    const body = JSON.parse(res.body);
    expect(body.items[0].matchId).toBe("match-pending");
    expect(body.items[0].matchStatus).toBe("auto_linked");
    // Repo badge withheld until human ratifies → confirmed.
    expect(body.items[0].repoName).toBeNull();
    await app.close();
  });

  // S4.1 — dashboard surfacing: transitionedAt + matchConfidence + triggerSummary + topEvidence.
  describe("S4.1 — surfaces transition timestamps, match confidence, and trigger evidence", () => {
    it("transitionedAt: sourced from the latest DocFreshnessStateTransition row", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      const latest = new Date("2026-05-10T12:00:00Z");
      const earlier = new Date("2026-04-01T00:00:00Z");
      mockPrisma.docFreshnessStateTransition.findMany.mockResolvedValue([
        // Sorted DESC by the route's query; route picks the first per docSource.
        { docSourceId: "ds-1", toState: "stale", transitionedAt: latest },
        { docSourceId: "ds-1", toState: "drifting", transitionedAt: earlier },
      ]);

      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      expect(body.items[0].transitionedAt).toBe(latest.toISOString());
      await app.close();
    });

    it("transitionedAt: null when there are no transitions yet", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      // Default mock returns []
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      expect(body.items[0].transitionedAt).toBeNull();
      await app.close();
    });

    it("matchConfidence: surfaces DocCodeMatch.score on a 0-100 scale", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      mockPrisma.docCodeMatch.findMany.mockResolvedValue([
        { id: "m1", docSourceId: "ds-1", status: "auto_linked", score: 62, repo: { name: "acme/api" } },
      ]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      expect(body.items[0].matchConfidence).toBe(62);
      await app.close();
    });

    it("matchConfidence: null when no match attached", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      expect(body.items[0].matchConfidence).toBeNull();
      await app.close();
    });

    it("triggerSummary: prefers spec signals when present", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      mockPrisma.docFreshnessState.findMany.mockResolvedValue([
        { docSourceId: "ds-1", state: "stale", reason: "spec broke", evidenceEventIds: ["evt-1"], evidenceSignalIds: ["sig-1", "sig-2"] },
      ]);
      mockPrisma.specChangeSignal.findMany.mockResolvedValue([
        { id: "sig-1", changeType: "endpoint_removed", pointer: "GET /widgets" },
        { id: "sig-2", changeType: "param_required_added", pointer: "POST /widgets#token" },
      ]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      expect(body.items[0].triggerSummary).toBe("endpoint_removed at GET /widgets (+1 more)");
      await app.close();
    });

    it("triggerSummary: falls back to commit headlines when no signals", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      mockPrisma.docFreshnessState.findMany.mockResolvedValue([
        { docSourceId: "ds-1", state: "drifting", reason: "code moved", evidenceEventIds: ["evt-1"], evidenceSignalIds: [] },
      ]);
      mockPrisma.repoChangeEvent.findMany.mockResolvedValue([
        {
          id: "evt-1",
          commitSha: "abc123",
          commitHeadline: "feat: add /items endpoint",
          authorLogin: "alice",
          authoredAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
          repo: { name: "widgets", fullName: "acme/widgets" },
          fileSignals: [],
        },
      ]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      expect(body.items[0].triggerSummary).toBe("feat: add /items endpoint in widgets (2d ago)");
      await app.close();
    });

    it("triggerSummary: null when there's no evidence at all", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      mockPrisma.docFreshnessState.findMany.mockResolvedValue([
        { docSourceId: "ds-1", state: "stale", reason: null, evidenceEventIds: [], evidenceSignalIds: [] },
      ]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      expect(body.items[0].triggerSummary).toBeNull();
      await app.close();
    });

    // Impact-1 — the events carry filesChanged so the dashboard Impact
    // column has a real file count + repoFullName for commit URLs.
    it("topEvidence: events carry filesChanged + repoFullName (Impact column)", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      mockPrisma.docFreshnessState.findMany.mockResolvedValue([
        { docSourceId: "ds-1", state: "stale", reason: "x", evidenceEventIds: ["evt-1"], evidenceSignalIds: [] },
      ]);
      mockPrisma.repoChangeEvent.findMany.mockResolvedValue([
        {
          id: "evt-1",
          commitSha: "sha-abc",
          commitHeadline: "feat: x",
          commitKind: "feat",
          authorLogin: "alice",
          authoredAt: new Date(),
          repo: { name: "widgets", fullName: "acme/widgets" },
          fileSignals: [{ filePath: "src/api/items.ts" }, { filePath: "src/api/widgets.ts" }],
        },
      ]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      const ev = body.items[0].topEvidence.events[0];
      expect(ev.repoFullName).toBe("acme/widgets");
      expect(ev.filesChanged).toEqual(["src/api/items.ts", "src/api/widgets.ts"]);
      // Backward-compat: repoName basename still on the wire.
      expect(ev.repoName).toBe("widgets");
      // Impact-1 trust verify: query selected fileSignals with take:20.
      const selectArgs = mockPrisma.repoChangeEvent.findMany.mock.calls[0]![0];
      expect(selectArgs.select.fileSignals).toEqual({
        select: { filePath: true },
        take: 20,
      });
      await app.close();
    });

    // P1.1 — server-parsed commit kind is selected from RepoChangeEvent
    // and shipped on each topEvidence.events[] row. The frontend uses this
    // in preference to its own regex re-parse — see
    // antatlas-app/src/lib/freshness.ts:parseCommitType.
    it("topEvidence: events carry the server-parsed commitKind (P1.1)", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      mockPrisma.docFreshnessState.findMany.mockResolvedValue([
        { docSourceId: "ds-1", state: "stale", reason: "x", evidenceEventIds: ["evt-1"], evidenceSignalIds: [] },
      ]);
      mockPrisma.repoChangeEvent.findMany.mockResolvedValue([
        {
          id: "evt-1",
          commitSha: "sha-abc",
          commitHeadline: "fix:no-space-after-colon",
          // Server parser tolerates the missing space; client's regex
          // would otherwise classify this as "other". Shipping commitKind
          // is the fix.
          commitKind: "fix",
          authorLogin: "alice",
          authoredAt: new Date(),
          repo: { name: "widgets", fullName: "acme/widgets" },
          fileSignals: [],
        },
      ]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      const ev = body.items[0].topEvidence.events[0];
      expect(ev.commitKind).toBe("fix");
      // Trust verify: the Prisma SELECT now requests `commitKind`.
      const selectArgs = mockPrisma.repoChangeEvent.findMany.mock.calls[0]![0];
      expect(selectArgs.select.commitKind).toBe(true);
      await app.close();
    });

    it("topEvidence: commitKind is null on the wire when the server couldn't parse it", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      mockPrisma.docFreshnessState.findMany.mockResolvedValue([
        { docSourceId: "ds-1", state: "stale", reason: "x", evidenceEventIds: ["evt-1"], evidenceSignalIds: [] },
      ]);
      mockPrisma.repoChangeEvent.findMany.mockResolvedValue([
        {
          id: "evt-1",
          commitSha: "sha-abc",
          commitHeadline: "Merge pull request #99",
          commitKind: null,  // non-conventional → server stored null
          authorLogin: "alice",
          authoredAt: new Date(),
          repo: { name: "widgets", fullName: "acme/widgets" },
          fileSignals: [],
        },
      ]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      expect(body.items[0].topEvidence.events[0].commitKind).toBeNull();
      await app.close();
    });

    it("topEvidence: returns top-3 events + top-3 signals for hover preview", async () => {
      mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
      mockPrisma.freshnessScore.count.mockResolvedValue(1);
      mockPrisma.docFreshnessState.findMany.mockResolvedValue([
        {
          docSourceId: "ds-1", state: "stale", reason: "x",
          evidenceEventIds: ["evt-1", "evt-2", "evt-3", "evt-4"],
          evidenceSignalIds: ["sig-1", "sig-2", "sig-3", "sig-4"],
        },
      ]);
      mockPrisma.repoChangeEvent.findMany.mockResolvedValue([
        { id: "evt-1", commitSha: "a", commitHeadline: "h1", authorLogin: "a1", authoredAt: new Date(), repo: { name: "r", fullName: "o/r" }, fileSignals: [{ filePath: "src/a.ts" }] },
        { id: "evt-2", commitSha: "b", commitHeadline: "h2", authorLogin: "a2", authoredAt: new Date(), repo: { name: "r", fullName: "o/r" }, fileSignals: [{ filePath: "src/b.ts" }, { filePath: "src/c.ts" }] },
        { id: "evt-3", commitSha: "c", commitHeadline: "h3", authorLogin: "a3", authoredAt: new Date(), repo: { name: "r", fullName: "o/r" }, fileSignals: [] },
      ]);
      mockPrisma.specChangeSignal.findMany.mockResolvedValue([
        { id: "sig-1", changeType: "endpoint_removed", pointer: "GET /a" },
        { id: "sig-2", changeType: "param_removed", pointer: "GET /a#x" },
        { id: "sig-3", changeType: "schema_field_added", pointer: "User.id" },
      ]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });
      const body = JSON.parse(res.body);
      const top = body.items[0].topEvidence;
      expect(top.events.map((e: { id: string }) => e.id)).toEqual(["evt-1", "evt-2", "evt-3"]);
      expect(top.signals.map((s: { id: string }) => s.id)).toEqual(["sig-1", "sig-2", "sig-3"]);
      // The 4th id was not in the queried set, so it's not in the response.
      const evidenceQueryArgs = mockPrisma.repoChangeEvent.findMany.mock.calls[0]![0];
      expect(evidenceQueryArgs.where.id.in).toEqual(["evt-1", "evt-2", "evt-3"]);
      await app.close();
    });
  });

  // Read-time trust gate: legacy FreshnessScore rows whose underlying match
  // has been re-classified to needs_review/unmapped/rejected/deferred must
  // never reach the Freshness page. computeFreshness deletes them on its own
  // pass but does not re-run on match-status edits — so the route filter is
  // the canonical guard. See auditFreshnessVsQueue.ts for the empirical case.
  it("filters FreshnessScore rows to display-trusted (confirmed only) matches at read time, with a draft bypass", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([]);
    mockPrisma.freshnessScore.count.mockResolvedValue(0);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    const findManyCall = mockPrisma.freshnessScore.findMany.mock.calls[0]?.[0];
    // The page filter is now an OR: drafts always pass (so freshly AI-generated
    // pages don't disappear before they're ratified), non-drafts must have a
    // confirmed match. Display gate is confirmed-only (DISPLAY_TRUSTED_STATUSES);
    // auto_linked feeds the worker but doesn't surface until human ratification.
    const orBranches = findManyCall.where.page.OR;
    expect(orBranches).toHaveLength(2);
    expect(orBranches[0]).toEqual({ status: "draft" });
    expect(orBranches[1].docSource.matches.some.status.in).toEqual(["confirmed"]);
    expect(orBranches[1].docSource.matches.some.status.in).not.toContain("auto_linked");
    expect(orBranches[1].docSource.matches.some.orgId).toBe("org-1");

    const countCall = mockPrisma.freshnessScore.count.mock.calls[0]?.[0];
    expect(countCall.where.page.OR[0]).toEqual({ status: "draft" });
    expect(countCall.where.page.OR[1].docSource.matches.some.status.in).toEqual(["confirmed"]);
    await app.close();
  });

  it("display-trust gate also applies to /summary so health score isn't diluted by unratified auto_linked rows", async () => {
    mockPrisma.freshnessScore.groupBy.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/freshness/summary" });

    const groupByCall = mockPrisma.freshnessScore.groupBy.mock.calls[0]?.[0];
    expect(groupByCall.where.page.docSource.matches.some.status.in).toEqual(["confirmed"]);
    expect(groupByCall.where.page.docSource.matches.some.status.in).not.toContain("auto_linked");
    await app.close();
  });

  it("T3 — matchId and matchStatus are null when the page has no DocCodeMatch yet", async () => {
    mockPrisma.freshnessScore.findMany.mockResolvedValue([fakeScore]);
    mockPrisma.freshnessScore.count.mockResolvedValue(1);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages" });

    const body = JSON.parse(res.body);
    expect(body.items[0].matchId).toBeNull();
    expect(body.items[0].matchStatus).toBeNull();
    expect(body.items[0].repoName).toBeNull();
    await app.close();
  });
});

describe("GET /api/v1/freshness/pages/:id", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
  });

  it("returns 404 when page not found", async () => {
    mockPrisma.freshnessScore.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages/nonexistent" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("returns freshness detail for a valid page", async () => {
    mockPrisma.freshnessScore.findFirst.mockResolvedValue({
      id: "fs-1",
      pageId: "page-1",
      score: "fresh",
      staleDays: 2,
      computedAt: new Date("2024-06-01T00:00:00Z"),
      docLastUpdatedAt: new Date("2024-05-30T00:00:00Z"),
      codeLastChangedAt: new Date("2024-06-01T00:00:00Z"),
      changeSummary: null,
      page: {
        title: "API Docs",
        confluencePageId: "cf-2",
        docSourceId: "ds-2",
        space: { key: "API", name: "API Reference" },
      },
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages/page-1" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.score).toBe("fresh");
    expect(body.pageTitle).toBe("API Docs");
    await app.close();
  });

  it("exposes state+reason from DocFreshnessState in detail response", async () => {
    mockPrisma.freshnessScore.findFirst.mockResolvedValue({
      id: "fs-1",
      pageId: "page-1",
      score: "stale",
      staleDays: 60,
      computedAt: new Date("2024-06-01T00:00:00Z"),
      docLastUpdatedAt: new Date("2024-04-01T00:00:00Z"),
      codeLastChangedAt: new Date("2024-05-30T00:00:00Z"),
      changeSummary: null,
      page: {
        title: "Stale Page",
        confluencePageId: "cf-3",
        docSourceId: "ds-3",
        space: { key: "API", name: "API Reference" },
      },
    });
    mockPrisma.docFreshnessState.findUnique.mockResolvedValue({
      state: "stale",
      reason: "repo changed 60 days after doc",
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages/page-1" });

    const body = JSON.parse(res.body);
    expect(body.state).toBe("stale");
    expect(body.reason).toContain("repo");
    expect(mockPrisma.docFreshnessState.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId_docSourceId: { orgId: "org-1", docSourceId: "ds-3" } },
      })
    );
    await app.close();
  });

  it("P1.4d — surfaces evidence (events + signals) joined to readable rows", async () => {
    mockPrisma.freshnessScore.findFirst.mockResolvedValue({
      id: "fs-evidence",
      pageId: "page-1",
      score: "stale",
      staleDays: 10,
      computedAt: new Date("2026-04-12T00:00:00Z"),
      docLastUpdatedAt: new Date("2026-04-01T00:00:00Z"),
      codeLastChangedAt: new Date("2026-04-08T00:00:00Z"),
      changeSummary: null,
      page: {
        title: "Orders API",
        confluencePageId: "cf-orders",
        docSourceId: "ds-orders",
        space: { key: "API", name: "API Reference" },
      },
    });
    mockPrisma.docFreshnessState.findUnique.mockResolvedValue({
      state: "stale",
      reason: "endpoint_removed",
      evidenceEventIds: ["evt-1", "evt-2"],
      evidenceSignalIds: ["sig-1"],
    });
    mockPrisma.repoChangeEvent.findMany.mockResolvedValue([
      {
        id: "evt-1",
        commitSha: "a1b2c3d",
        ref: "refs/heads/main",
        authorLogin: "alice",
        authoredAt: new Date("2026-04-08T00:00:00Z"),
        prNumber: 842,
        source: "pr_merge",
        repo: { fullName: "acme/api-service" },
        fileSignals: [{ filePath: "src/routes/orders.ts" }],
      },
      {
        id: "evt-2",
        commitSha: "e4f5g6h",
        ref: "refs/heads/main",
        authorLogin: "bob",
        authoredAt: new Date("2026-04-09T00:00:00Z"),
        prNumber: null,
        source: "push",
        repo: { fullName: "acme/api-service" },
        fileSignals: [],
      },
    ]);
    mockPrisma.specChangeSignal.findMany.mockResolvedValue([
      {
        id: "sig-1",
        changeType: "endpoint_removed",
        pointer: "POST /orders",
        eventId: "evt-1",
        event: {
          commitSha: "a1b2c3d",
          authoredAt: new Date("2026-04-08T00:00:00Z"),
          authorLogin: "alice",
          prNumber: 842,
          repo: { fullName: "acme/api-service" },
        },
      },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages/page-1" });

    const body = JSON.parse(res.body);
    expect(body.evidence).toBeDefined();
    expect(body.evidence.events).toHaveLength(2);
    expect(body.evidence.events[0]).toMatchObject({
      id: "evt-1",
      commitSha: "a1b2c3d",
      authorLogin: "alice",
      prNumber: 842,
      source: "pr_merge",
      repoFullName: "acme/api-service",
      // Impact-1 — filesChanged is on the detail route too. The mock for
      // evt-1 has one file; evt-2 has zero (legitimate empty case).
      filesChanged: ["src/routes/orders.ts"],
    });
    expect(body.evidence.events[1].filesChanged).toEqual([]);
    expect(body.evidence.signals).toHaveLength(1);
    expect(body.evidence.signals[0]).toMatchObject({
      id: "sig-1",
      changeType: "endpoint_removed",
      pointer: "POST /orders",
      commitSha: "a1b2c3d",
    });
    expect(body.evidence.truncated).toEqual({ events: false, signals: false });

    // Impact-1 — the detail route MUST cap the per-event fileSignals
    // join at 20 paths to keep the payload bounded. Without this assert,
    // a doc that touches 500 files would explode the response and any
    // downstream consumer parsing it. List route has the same cap with
    // its own assertion; this is the parallel guard on the detail route.
    const evtSelectArgs = mockPrisma.repoChangeEvent.findMany.mock.calls[0]![0];
    expect(evtSelectArgs.select.fileSignals).toEqual({
      select: { filePath: true },
      take: 20,
    });

    await app.close();
  });

  it("P1.4d — empty evidence arrays render cleanly when no event/signal IDs", async () => {
    mockPrisma.freshnessScore.findFirst.mockResolvedValue({
      id: "fs-empty",
      pageId: "page-1",
      score: "fresh",
      staleDays: 0,
      computedAt: new Date(),
      docLastUpdatedAt: new Date(),
      codeLastChangedAt: null,
      changeSummary: null,
      page: {
        title: "Doc",
        confluencePageId: "cf-1",
        docSourceId: "ds-1",
        space: { key: "ENG", name: "Engineering" },
      },
    });
    mockPrisma.docFreshnessState.findUnique.mockResolvedValue({
      state: "fresh",
      reason: "no relevant changes",
      evidenceEventIds: [],
      evidenceSignalIds: [],
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/pages/page-1" });

    const body = JSON.parse(res.body);
    expect(body.evidence).toEqual({
      events: [],
      signals: [],
      truncated: { events: false, signals: false },
    });
    expect(mockPrisma.repoChangeEvent.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.specChangeSignal.findMany).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("POST /api/v1/freshness/refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
  });

  it("returns 400 when no Confluence connection is configured", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh" });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("claims the sync via updateMany guard and returns 202 when stage is terminal", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "cc-1" });
    mockPrisma.confluenceConnection.updateMany.mockResolvedValue({ count: 1 });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh" });

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).status).toBe("refresh_started");
    // T11: claim guard accepts EITHER terminal stage OR a stale in-flight stage past TTL.
    const call = mockPrisma.confluenceConnection.updateMany.mock.calls[0]?.[0];
    expect(call.where.orgId).toBe("org-1");
    expect(call.where.OR[0]).toEqual({ syncStage: { notIn: ["ingesting", "linking", "computing"] } });
    expect(call.where.OR[1].syncStage).toEqual({ in: ["ingesting", "linking", "computing"] });
    expect(call.where.OR[1].syncStartedAt.lt).toBeInstanceOf(Date);
    await app.close();
  });

  it("T11: takes over a stuck in-flight sync after TTL — claim guard's OR branch fires", async () => {
    // Simulate: a previous worker crashed mid-flight past the TTL. The
    // TTL branch in the claim's where clause (syncStage in_flight AND
    // syncStartedAt < now - STUCK_SYNC_AFTER_MS) lets a new refresh
    // succeed instead of being permanently blocked. Threshold was 30min
    // pre-2026-06-08; tightened to 5min so a real worker crash auto-
    // recovers an order of magnitude faster.
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "cc-1" });
    mockPrisma.confluenceConnection.updateMany.mockResolvedValue({ count: 1 });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh" });

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).status).toBe("refresh_started");
    const call = mockPrisma.confluenceConnection.updateMany.mock.calls[0]?.[0];
    const cutoff: Date = call.where.OR[1].syncStartedAt.lt;
    const elapsedMs = Date.now() - cutoff.getTime();
    expect(elapsedMs).toBeGreaterThanOrEqual(5 * 60 * 1000 - 1000);
    expect(elapsedMs).toBeLessThanOrEqual(5 * 60 * 1000 + 1000);
    await app.close();
  });

  it("returns already_running with current stage when claim fails (TOCTOU guard)", async () => {
    mockPrisma.confluenceConnection.findUnique
      .mockResolvedValueOnce({ id: "cc-1" })
      .mockResolvedValueOnce({ syncStage: "linking", syncStartedAt: new Date("2024-06-01") });
    mockPrisma.confluenceConnection.updateMany.mockResolvedValue({ count: 0 });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe("already_running");
    expect(body.stage).toBe("linking");
    await app.close();
  });

  // P1 cancel + progress claim (2026-05-14): the refresh claim must clear
  // progress + cancel columns so every fresh run starts with a clean
  // slate. Worker cancel checks then only fire on user-initiated cancels.
  it("clears syncCancelRequestedAt + progress columns + drop visibility on claim", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "cc-1" });
    mockPrisma.confluenceConnection.updateMany.mockResolvedValue({ count: 1 });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "POST", url: "/api/v1/freshness/refresh" });

    const call = mockPrisma.confluenceConnection.updateMany.mock.calls[0]?.[0];
    expect(call.data.syncCancelRequestedAt).toBeNull();
    expect(call.data.syncPageTotal).toBeNull();
    expect(call.data.syncPageProcessed).toBeNull();
    expect(call.data.syncDroppedAt).toBeNull();
    expect(call.data.syncDroppedReason).toBeNull();
    await app.close();
  });

  // S1.1 — Refresh = FULL refresh. The button label promises both
  // sides; the route must enqueue Confluence + GitHub ingest. Without
  // this, a click on Refresh only pulls Confluence and the dashboard
  // silently keeps showing stale commit-side data.
  it("enqueues BOTH INGEST_CONFLUENCE and INGEST_REPOS when a GitHub connection exists", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "cc-1" });
    mockPrisma.confluenceConnection.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue({ installationId: BigInt(123456) });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "POST", url: "/api/v1/freshness/refresh" });

    expect(queueMocks.confluenceQueueAdd).toHaveBeenCalledTimes(1);
    // ATL-046 — payloads now carry parentRequestId (null in tests where the
    // observability plugin isn't bound to the test server).
    expect(queueMocks.confluenceQueueAdd.mock.calls[0]?.[1]).toEqual({
      orgId: "org-1",
      parentRequestId: null,
    });
    expect(queueMocks.githubQueueAdd).toHaveBeenCalledTimes(1);
    // The payload now includes syncJobId — the route creates a
    // syncJob row before enqueueing so the worker can write
    // progress updates. Without this the FreshnessPage stepper
    // sits at "GitHub 0%" for the full ingest.
    expect(queueMocks.githubQueueAdd.mock.calls[0]?.[1]).toEqual({
      orgId: "org-1",
      installationId: 123456,
      syncJobId: "new-sync-job-id",
      parentRequestId: null,
    });
    expect(mockPrisma.syncJob.create).toHaveBeenCalledWith({
      data: { orgId: "org-1", scope: "org" },
    });
    await app.close();
  });

  it("does NOT create a syncJob row when the dedup short-circuits the GitHub enqueue", async () => {
    // Guard against the regression: if we create the row even
    // when we're skipping the enqueue, the row sits orphaned in
    // `active` until the reaper runs — exactly the failure mode
    // that produced "GitHub 0%" for 30 min today.
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "cc-1" });
    mockPrisma.confluenceConnection.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue({ installationId: BigInt(123456) });
    mockPrisma.syncJob.findFirst.mockResolvedValue({ id: "existing-active-job" });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "POST", url: "/api/v1/freshness/refresh" });

    expect(queueMocks.githubQueueAdd).not.toHaveBeenCalled();
    expect(mockPrisma.syncJob.create).not.toHaveBeenCalled();
    await app.close();
  });

  // S1.1 — Backward-compatible: orgs that haven't connected GitHub yet
  // get a Confluence-only refresh + a 202. The route must NOT throw on
  // null gitHubConnection.
  it("enqueues only INGEST_CONFLUENCE when no GitHub connection exists (backward-compatible)", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "cc-1" });
    mockPrisma.confluenceConnection.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh" });

    expect(res.statusCode).toBe(202);
    expect(queueMocks.confluenceQueueAdd).toHaveBeenCalledTimes(1);
    expect(queueMocks.githubQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  // S3.1 — every Refresh enqueues a delayed catch-up COMPUTE_FRESHNESS
  // so deploy-skew + missed-event scenarios don't leave the dashboard
  // permanently stale. The 60s delay lets the ingest chains land first.
  it("enqueues a delayed org-wide COMPUTE_FRESHNESS on every Refresh (catch-up)", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "cc-1" });
    mockPrisma.confluenceConnection.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "POST", url: "/api/v1/freshness/refresh" });

    expect(queueMocks.freshnessQueueAdd).toHaveBeenCalledTimes(1);
    const [jobName, payload, opts] = queueMocks.freshnessQueueAdd.mock.calls[0]!;
    expect(jobName).toBe("compute-freshness");
    expect(payload).toEqual({ orgId: "org-1", parentRequestId: null });
    // Delay must be at least 30s — loose lower bound to allow a future
    // tweak from 60s to e.g. 45s without breaking the test.
    expect(opts.delay).toBeGreaterThanOrEqual(30_000);
    await app.close();
  });

  // S3.2 — when an active org-scoped syncJob already exists, the route
  // skips the INGEST_REPOS enqueue (no queue pollution from rapid
  // clicks). Confluence enqueue + catch-up freshness still fire so the
  // user-visible behavior is honest.
  it("skips INGEST_REPOS enqueue when an org-scoped sync is already active (dedup)", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "cc-1" });
    mockPrisma.confluenceConnection.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue({ installationId: BigInt(123456) });
    mockPrisma.syncJob.findFirst.mockResolvedValue({ id: "existing-active-job" });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh" });

    expect(res.statusCode).toBe(202);
    expect(queueMocks.githubQueueAdd).not.toHaveBeenCalled();
    expect(queueMocks.confluenceQueueAdd).toHaveBeenCalledTimes(1);
    // The catch-up freshness still fires even when github dedupes —
    // user-facing intent ("recompute everything") doesn't change.
    expect(queueMocks.freshnessQueueAdd).toHaveBeenCalledTimes(1);
    // Verify the dedup query is scoped to the right org + active status.
    expect(mockPrisma.syncJob.findFirst).toHaveBeenCalledWith({
      where: { orgId: "org-1", scope: "org", status: "active" },
      select: { id: true },
    });
    await app.close();
  });
});

// M1 — explicit "Mark as updated" attestation. Bumps lastUpdatedAt +
// enqueues targeted COMPUTE_FRESHNESS. Designed for the workflow:
// user publishes a Confluence edit, then clicks this to make AntAtlas
// re-evaluate without waiting for a webhook (which isn't auto-wired).
describe("POST /api/v1/freshness/pages/:id/mark-updated", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
  });

  it("404 when the page doesn't exist or belongs to another org", async () => {
    mockPrisma.confluencePage.findFirst.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/freshness/pages/page-xyz/mark-updated",
    });
    expect(res.statusCode).toBe(404);
    expect(mockPrisma.confluencePage.update).not.toHaveBeenCalled();
    expect(queueMocks.freshnessQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("bumps lastUpdatedAt to now() + enqueues COMPUTE_FRESHNESS targeted at the page", async () => {
    mockPrisma.confluencePage.findFirst.mockResolvedValue({ id: "page-1" });
    mockPrisma.confluencePage.update.mockResolvedValue({ id: "page-1" });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/freshness/pages/page-1/mark-updated",
    });

    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body.status).toBe("marked_updated");
    expect(typeof body.lastUpdatedAt).toBe("string");

    // DB-side: update fires with `lastUpdatedAt` set to a Date close to now.
    expect(mockPrisma.confluencePage.update).toHaveBeenCalledTimes(1);
    const updateCall = mockPrisma.confluencePage.update.mock.calls[0]?.[0];
    expect(updateCall.where).toEqual({ id: "page-1" });
    expect(updateCall.data.lastUpdatedAt).toBeInstanceOf(Date);
    const elapsedMs = Date.now() - (updateCall.data.lastUpdatedAt as Date).getTime();
    expect(elapsedMs).toBeGreaterThanOrEqual(0);
    expect(elapsedMs).toBeLessThan(2000);

    // Targeted freshness recompute — pageIds[] avoids org-wide rescore.
    expect(queueMocks.freshnessQueueAdd).toHaveBeenCalledTimes(1);
    expect(queueMocks.freshnessQueueAdd.mock.calls[0]?.[1]).toEqual({
      orgId: "org-1",
      pageIds: ["page-1"],
      parentRequestId: null,
    });

    await app.close();
  });

  // Trust: cross-org isolation is enforced via the spaces join in the
  // findFirst predicate. Asserting the where clause pins this so a
  // future regression that drops the join surfaces here.
  it("scopes page lookup to request.org.id via the spaces join", async () => {
    mockPrisma.confluencePage.findFirst.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "POST",
      url: "/api/v1/freshness/pages/page-1/mark-updated",
    });
    const call = mockPrisma.confluencePage.findFirst.mock.calls[0]?.[0];
    expect(call.where).toEqual({
      id: "page-1",
      space: { orgId: "org-1" },
    });
    await app.close();
  });
});

describe("POST /api/v1/freshness/refresh/cancel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
  });

  it("returns 401 without auth (symmetric with the /refresh endpoint guard)", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh/cancel" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns 400 when no Confluence connection is configured", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh/cancel" });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("flips syncCancelRequestedAt and returns 202 when a refresh is in flight", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({
      id: "cc-1",
      syncStage: "ingesting",
      syncCancelRequestedAt: null,
    });
    // Reconciliation guard expects a live sync_job — return one.
    mockPrisma.syncJob.findFirst.mockResolvedValue({ id: "sj-live" });
    mockPrisma.confluenceConnection.update.mockResolvedValue({});

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh/cancel" });

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).status).toBe("cancel_requested");
    const call = mockPrisma.confluenceConnection.update.mock.calls[0]?.[0];
    expect(call.where.orgId).toBe("org-1");
    expect(call.data.syncCancelRequestedAt).toBeInstanceOf(Date);
    await app.close();
  });

  it("reconciles a zombie chain (syncStage in_flight, no live sync_job) by resetting stage to dropped", async () => {
    // The bug this guards against: API + worker disagreed and
    // ConfluenceConnection.syncStage said "ingesting" even though no
    // chain was running. Pre-fix, Cancel would set
    // syncCancelRequestedAt → no worker to read it → UI pinned in
    // "Cancelling…" forever. Reconciliation resets stage synchronously
    // so the user's click visibly clears stuck state.
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({
      id: "cc-1",
      syncStage: "ingesting",
      syncCancelRequestedAt: null,
    });
    mockPrisma.syncJob.findFirst.mockResolvedValue(null); // No live work.
    mockPrisma.confluenceConnection.update.mockResolvedValue({});

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh/cancel" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe("reconciled");
    const call = mockPrisma.confluenceConnection.update.mock.calls[0]?.[0];
    expect(call.data.syncStage).toBe("dropped");
    expect(call.data.syncCancelRequestedAt).toBeNull();
    expect(call.data.syncFinishedAt).toBeInstanceOf(Date);
    await app.close();
  });

  it("is idempotent — already_requested when a cancel was already set", async () => {
    const prevRequestedAt = new Date("2026-05-14T10:30:00Z");
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({
      id: "cc-1",
      syncStage: "linking",
      syncCancelRequestedAt: prevRequestedAt,
    });
    mockPrisma.syncJob.findFirst.mockResolvedValue({ id: "sj-live" });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh/cancel" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe("already_requested");
    expect(new Date(body.requestedAt).toISOString()).toBe(prevRequestedAt.toISOString());
    expect(mockPrisma.confluenceConnection.update).not.toHaveBeenCalled();
    await app.close();
  });

  it("noop when no refresh is in flight (syncStage='done')", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({
      id: "cc-1",
      syncStage: "done",
      syncCancelRequestedAt: null,
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/freshness/refresh/cancel" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe("noop");
    expect(mockPrisma.confluenceConnection.update).not.toHaveBeenCalled();
    await app.close();
  });
});

// ─── /undocumented (the surface a freshly-synced repo lands on if no
//     match was found) ─────────────────────────────────────────────────

describe("GET /api/v1/freshness/undocumented", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
    mockPrisma.serviceNode.findMany.mockResolvedValue([]);
    mockPrisma.docCodeRef.findMany.mockResolvedValue([]);
    mockPrisma.docGeneration.findMany.mockResolvedValue([]);
    mockPrisma.repository.findMany.mockResolvedValue([]);
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns an empty list when no repos exist", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ services: [] });
    await app.close();
  });

  it("includes a brand-new repo with no DocCodeRef", async () => {
    // The user's flow: just synced a new repo, linkDocsToCode found no
    // matching Confluence doc → no DocCodeRef row exists for it. The
    // endpoint must surface it as undocumented.
    mockPrisma.repository.findMany.mockResolvedValue([
      { id: "repo-new", name: "new-svc", fullName: "acme/new-svc", language: "TypeScript" },
    ]);
    mockPrisma.serviceNode.findMany.mockResolvedValue([
      { id: "node-1", repoId: "repo-new", metadata: { repoFullName: "acme/new-svc" } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.services).toHaveLength(1);
    expect(body.services[0]).toMatchObject({
      id: "repo-new",
      name: "new-svc",
      fullName: "acme/new-svc",
      language: "TypeScript",
      serviceNodeId: "node-1",
    });
    await app.close();
  });

  it("excludes repos that already have at least one DocCodeRef linking them to a Confluence page", async () => {
    mockPrisma.repository.findMany.mockResolvedValue([]); // already excluded by query
    mockPrisma.docCodeRef.findMany.mockResolvedValue([{ repoId: "repo-existing" }]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    expect(res.statusCode).toBe(200);

    // The endpoint passes excludedRepoIds → repository.findMany filter.
    // Verify the where clause excluded the documented repo.
    const findArg = mockPrisma.repository.findMany.mock.calls[0]![0] as {
      where: { id?: { notIn: string[] } };
    };
    expect(findArg.where.id?.notIn).toContain("repo-existing");
    await app.close();
  });

  it("excludes repos with a COMPLETED doc generation (created), via repoId or serviceNode", async () => {
    // A finished generation closes the gap — the repo IS documented now.
    // Pending/generating do NOT exclude — see the next test.
    mockPrisma.repository.findMany.mockResolvedValue([]);
    mockPrisma.docGeneration.findMany.mockResolvedValue([
      { repoId: "repo-completed", serviceNodeId: null },
      { repoId: null, serviceNodeId: "node-via-service" },
    ]);
    mockPrisma.serviceNode.findMany.mockResolvedValue([
      { id: "node-via-service", repoId: "repo-via-service", metadata: {} },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });

    const findArg = mockPrisma.repository.findMany.mock.calls[0]![0] as {
      where: { id?: { notIn: string[] } };
    };
    expect(findArg.where.id?.notIn).toEqual(
      expect.arrayContaining(["repo-completed", "repo-via-service"]),
    );
    await app.close();
  });

  it("queries DocGeneration with status='created' only (pending/generating remain visible)", async () => {
    // Bug fix: a "Generate doc" click writes a pending DocGeneration row.
    // Excluding pending/generating made the row vanish from Coverage gaps,
    // hiding the user's own click. Now only `created` rows close the gap;
    // pending/generating stay so the UI can render the progress bar.
    mockPrisma.repository.findMany.mockResolvedValue([]);
    mockPrisma.docGeneration.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });

    const docGenCalls = mockPrisma.docGeneration.findMany.mock.calls;
    // First call is the one inside the gaps handler (other calls may be
    // unrelated mocks). Find by `status.in` shape.
    const completedFilter = docGenCalls.find(
      (c) => (c[0] as { where?: { status?: { in?: string[] } } })?.where?.status?.in,
    )?.[0] as { where: { status: { in: string[] } } } | undefined;
    expect(completedFilter?.where.status.in).toEqual(["created"]);
    expect(completedFilter?.where.status.in).not.toContain("pending");
    expect(completedFilter?.where.status.in).not.toContain("generating");
    await app.close();
  });

  it("falls back to the metadata.repoFullName lookup when ServiceNode.repoId is stale", async () => {
    // The endpoint maps repo → serviceNode in two passes: first by
    // ServiceNode.repoId, then by metadata.repoFullName. Verify the
    // fallback when the FK is null but the metadata still points home.
    mockPrisma.repository.findMany.mockResolvedValue([
      { id: "repo-orphan-fk", name: "fk-stale", fullName: "acme/fk-stale", language: "Go" },
    ]);
    mockPrisma.serviceNode.findMany.mockResolvedValue([
      // repoId is null (FK was reset by ingestRepos pruning) but the
      // metadata still names the repo.
      { id: "node-by-meta", repoId: null, metadata: { repoFullName: "acme/fk-stale" } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    expect(body.services[0].serviceNodeId).toBe("node-by-meta");
    await app.close();
  });

  // P3 — coverage gap discriminator. Phase 1 emits 'repo'; Phase 3
  // (this commit) adds 'space'. Future phases add 'spec' and
  // 'service_node'. Pinning the field shape means subsequent phases
  // extend the response without surprising existing consumers.
  it("every repo row carries kind: 'repo' (regression guard for Phase 1)", async () => {
    mockPrisma.repository.findMany.mockResolvedValue([
      { id: "r1", name: "a", fullName: "acme/a", language: "Go" },
      { id: "r2", name: "b", fullName: "acme/b", language: "TypeScript" },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    expect(body.services).toHaveLength(2);
    for (const s of body.services) {
      expect(s.kind).toBe("repo");
    }
  });

  // ─── Phase 3 — `space` kind ───────────────────────────────────────
  //
  // A Confluence space is a coverage gap when no page in the space
  // has a trusted DocCodeMatch via its DocSource. The customer
  // question this answers: "do we have spaces that don't connect
  // to any of our code?"

  it("space with NO trusted-match pages surfaces as kind='space' coverage gap", async () => {
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-1", confluenceSpaceId: "cf-1", key: "API", name: "API Reference" },
    ]);
    // No trusted pages in any space, no pending pages either → structural.
    mockPrisma.confluencePage.findMany.mockResolvedValue([]);
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({
      siteUrl: "https://acme.atlassian.net",
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    const spaceRows = body.services.filter((s: { kind: string }) => s.kind === "space");
    expect(spaceRows).toHaveLength(1);
    expect(spaceRows[0]).toMatchObject({
      kind: "space",
      id: "spc-1",
      name: "API Reference",
      fullName: "API · API Reference",
      spaceKey: "API",
      siteUrl: "https://acme.atlassian.net",
      language: null,
      serviceNodeId: null,
      // Phase 3.5 sub-typing: no matches at all in this space → structural.
      flavor: "structural",
      pendingMatchCount: 0,
    });
  });

  // ─── Phase 3.5 — space-row flavor sub-typing (test_space_1 fix) ──
  //
  // The collision a reviewer hit before this: a space with N pages all
  // in unmapped state surfaced as a coverage gap AND showed N rows on
  // Review queue. The flavor field tells the frontend which verb to
  // render so the rollup is honest about its relationship to the
  // queue (cross-link instead of duplicate).

  it("space with pending matches → flavor='triage_backlog' + pendingMatchCount", async () => {
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-1", confluenceSpaceId: "cf-1", key: "TST", name: "test_space_1" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValueOnce([]); // covered: none
    // Pending query is on DocCodeMatch (one row per match) so the
    // count surfaced to the UI matches the row count the user sees
    // in the deeplinked queue.
    mockPrisma.docCodeMatch.findMany.mockResolvedValueOnce([
      { docSource: { confluencePage: { spaceId: "spc-1" } } },
      { docSource: { confluencePage: { spaceId: "spc-1" } } },
      { docSource: { confluencePage: { spaceId: "spc-1" } } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRow = body.services.find((s: { kind: string }) => s.kind === "space");
    expect(spaceRow).toBeDefined();
    expect(spaceRow.flavor).toBe("triage_backlog");
    expect(spaceRow.pendingMatchCount).toBe(3);
  });

  it("space with ONLY auto_linked matches (no human Confirm yet) surfaces as triage_backlog — the lystio-assignment 2/3 scenario", async () => {
    // Real-world bug: a space whose only matches are engine-confidence
    // (auto_linked) was being treated as "covered" by the old gate
    // that included auto_linked in FRESHNESS_ELIGIBLE_STATUSES. The
    // user reported lystio-assignment 2/3 (auto_linked, score 90) hid
    // their parent spaces from coverage gaps even though no human had
    // ratified the matches. After the fix:
    //   • covered query uses DISPLAY_TRUSTED_STATUSES = [confirmed],
    //     so auto_linked doesn't count as covered.
    //   • pending query includes auto_linked, so the space surfaces
    //     as triage_backlog with auto_linked in the badge count.
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-1", confluenceSpaceId: "cf-1", key: "TST", name: "test_space_2" },
    ]);
    // Covered query (confirmed only) finds nothing.
    mockPrisma.confluencePage.findMany.mockResolvedValueOnce([]);
    // Pending query finds the auto_linked match.
    mockPrisma.docCodeMatch.findMany.mockResolvedValueOnce([
      { docSource: { confluencePage: { spaceId: "spc-1" } } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRow = body.services.find((s: { kind: string }) => s.kind === "space");
    expect(spaceRow).toBeDefined();
    expect(spaceRow.flavor).toBe("triage_backlog");
    expect(spaceRow.pendingMatchCount).toBe(1);
  });

  it("pendingMatchCount counts matches not pages — 1 page × N matches → count=N", async () => {
    // Bug guard: counting pages (via `confluencePage.findMany` with
    // a `some` filter) would emit pendingMatchCount=1 for a space
    // whose single page has 3 unmapped matches — but the deeplink
    // returns 3 rows. The count must equal the queue size.
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-1", confluenceSpaceId: "x", key: "K", name: "N" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValueOnce([]); // covered: none
    // Two matches, both on the same page (same spaceId). Page-count
    // would yield 1; match-count yields 2 (correct).
    mockPrisma.docCodeMatch.findMany.mockResolvedValueOnce([
      { docSource: { confluencePage: { spaceId: "spc-1" } } },
      { docSource: { confluencePage: { spaceId: "spc-1" } } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRow = body.services.find((s: { kind: string }) => s.kind === "space");
    expect(spaceRow.pendingMatchCount).toBe(2);
  });

  it("the pending query is gated on status IN (unmapped, needs_review, auto_linked) only", async () => {
    // Terminal statuses (rejected/deferred) and confirmed ones don't
    // contribute to triage_backlog. auto_linked DOES — it's the
    // engine's high-confidence guess that still needs human Confirm,
    // matching the DISPLAY_TRUSTED_STATUSES = [confirmed] gate used
    // for the covered query.
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-1", confluenceSpaceId: "x", key: "K", name: "N" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValueOnce([]);
    mockPrisma.docCodeMatch.findMany.mockResolvedValueOnce([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });

    // The pending query lives on docCodeMatch.findMany (covered is the
    // only confluencePage.findMany call). Inspect its where.status.in.
    const pendingCall = mockPrisma.docCodeMatch.findMany.mock.calls[0]?.[0] as {
      where?: { status?: { in?: string[] } };
    };
    expect(pendingCall?.where?.status?.in).toEqual(
      expect.arrayContaining(["unmapped", "needs_review", "auto_linked"]),
    );
    expect(pendingCall?.where?.status?.in).not.toContain("rejected");
    expect(pendingCall?.where?.status?.in).not.toContain("deferred");
    expect(pendingCall?.where?.status?.in).not.toContain("confirmed");
  });

  it("the pending query is org-scoped at root AND through the docSource → page → space chain (cross-tenant guard)", async () => {
    // Multi-tenant isolation: a pending count is exposed in the
    // response. If either the root orgId OR the nested space.orgId
    // is dropped, we'd leak counts across orgs. Pin both layers.
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-1", confluenceSpaceId: "x", key: "K", name: "N" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValueOnce([]);
    mockPrisma.docCodeMatch.findMany.mockResolvedValueOnce([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });

    const pendingCall = mockPrisma.docCodeMatch.findMany.mock.calls[0]?.[0] as {
      where?: {
        orgId?: string;
        docSource?: { confluencePage?: { space?: { orgId?: string } } };
      };
    };
    expect(pendingCall?.where?.orgId).toBe("org-1");
    expect(pendingCall?.where?.docSource?.confluencePage?.space?.orgId).toBe("org-1");
  });

  it("pending matches whose docSource has no confluencePage are silently skipped (raw spec match defensive)", async () => {
    // A DocCodeMatch may belong to a DocSource that is a raw spec,
    // not a Confluence page. The where clause filters those out, but
    // a defensive guard in the iteration (`if (sid)`) protects
    // against any mock/test fixture or future schema change that
    // yields a row without a spaceId. Pin the defensive behavior.
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-1", confluenceSpaceId: "x", key: "K", name: "N" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValueOnce([]);
    mockPrisma.docCodeMatch.findMany.mockResolvedValueOnce([
      { docSource: { confluencePage: { spaceId: "spc-1" } } },
      { docSource: { confluencePage: null } }, // raw spec match
      { docSource: null }, // null guard
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRow = body.services.find((s: { kind: string }) => s.kind === "space");
    // Only the one with a real spaceId counts → 1, not 3.
    expect(spaceRow.pendingMatchCount).toBe(1);
    expect(spaceRow.flavor).toBe("triage_backlog");
  });

  it("space with all-terminal matches (no pending) → flavor='structural' (engine attempted, reviewer rejected)", async () => {
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-1", confluenceSpaceId: "x", key: "K", name: "N" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValueOnce([]); // covered: none
    mockPrisma.docCodeMatch.findMany.mockResolvedValueOnce([]); // pending: none

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRow = body.services.find((s: { kind: string }) => s.kind === "space");
    expect(spaceRow.flavor).toBe("structural");
    expect(spaceRow.pendingMatchCount).toBe(0);
  });

  it("space WITH at least one trusted-match page is excluded (covered → not a gap)", async () => {
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-covered", confluenceSpaceId: "cf-c", key: "DOC", name: "Documented" },
      { id: "spc-orphan", confluenceSpaceId: "cf-o", key: "ORF", name: "Orphan" },
    ]);
    // The covered space has a page with a trusted match — Prisma's
    // distinct query returns that spaceId in the "coveredPages" set.
    mockPrisma.confluencePage.findMany.mockResolvedValue([{ spaceId: "spc-covered" }]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRows = body.services.filter((s: { kind: string }) => s.kind === "space");
    // Only the orphan space surfaces — the covered one was filtered out.
    expect(spaceRows).toHaveLength(1);
    expect(spaceRows[0].id).toBe("spc-orphan");
  });

  it("space with both trusted AND pending matches surfaces as triage_backlog (pending wins, not 'covered')", async () => {
    // The right product rule: a space has triage work as long as it
    // has ≥1 pending match — the presence of an unrelated trusted
    // match (e.g. one auto-generated tech doc anchored to one repo)
    // doesn't mean the space is "covered." Earlier behaviour hid
    // these spaces and made every other page's unmapped work
    // invisible from the Coverage gaps surface; that was wrong.
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-mixed", confluenceSpaceId: "cf-m", key: "MIX", name: "Mixed" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValueOnce([{ spaceId: "spc-mixed" }]);
    mockPrisma.docCodeMatch.findMany.mockResolvedValueOnce([
      { docSource: { confluencePage: { spaceId: "spc-mixed" } } },
      { docSource: { confluencePage: { spaceId: "spc-mixed" } } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRows = body.services.filter((s: { kind: string }) => s.kind === "space");
    expect(spaceRows).toHaveLength(1);
    expect(spaceRows[0].id).toBe("spc-mixed");
    expect(spaceRows[0].flavor).toBe("triage_backlog");
    expect(spaceRows[0].pendingMatchCount).toBe(2);
  });

  it("space with trusted matches and zero pending is hidden (fully covered, no triage left)", async () => {
    // The genuine "covered" case: every page in the space has a
    // trusted match, no unmapped/needs_review work remains. Hiding
    // the row is right — the Coverage gaps surface is for spaces
    // that need attention, not for celebrating the done ones.
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-done", confluenceSpaceId: "cf-d", key: "DONE", name: "Fully covered" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValueOnce([{ spaceId: "spc-done" }]); // covered
    mockPrisma.docCodeMatch.findMany.mockResolvedValueOnce([]); // pending: none

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRows = body.services.filter((s: { kind: string }) => s.kind === "space");
    expect(spaceRows).toHaveLength(0);
  });

  it("the page query for trusted matches is properly scoped to org + DISPLAY_TRUSTED_STATUSES (confirmed only)", async () => {
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "s1", confluenceSpaceId: "x", key: "K", name: "N" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });

    // Cross-tenant guard + display-trust gate: the query that decides
    // "covered" filters on orgId AND status=confirmed only. auto_linked
    // doesn't count as covered until a human ratifies (queueBuckets.ts
    // philosophy: auto_linked is action-required, not trusted).
    const findArg = mockPrisma.confluencePage.findMany.mock.calls[0]![0];
    expect(findArg.where.space.orgId).toBe("org-1");
    expect(findArg.where.docSource.matches.some.orgId).toBe("org-1");
    expect(findArg.where.docSource.matches.some.status.in).toEqual(["confirmed"]);
    expect(findArg.where.docSource.matches.some.status.in).not.toContain("auto_linked");
    expect(findArg.distinct).toEqual(["spaceId"]);
  });

  it("returns repo + space rows together in a single response (multi-kind unification)", async () => {
    mockPrisma.repository.findMany.mockResolvedValue([
      { id: "r1", name: "billing", fullName: "acme/billing", language: "Go" },
    ]);
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-1", confluenceSpaceId: "x", key: "API", name: "API" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    // Repo first, space second — both kinds in one response.
    expect(body.services).toHaveLength(2);
    expect(body.services[0].kind).toBe("repo");
    expect(body.services[1].kind).toBe("space");
  });

  it("zero spaces in the org → zero space rows; the trusted-match query is skipped (perf)", async () => {
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRows = body.services.filter((s: { kind: string }) => s.kind === "space");
    expect(spaceRows).toHaveLength(0);
    // Skip the trusted-match query when no spaces exist — saves a join
    // on orgs that haven't connected Confluence.
    expect(mockPrisma.confluencePage.findMany).not.toHaveBeenCalled();
  });

  // ─── Item 2 — coverage-gap dismissals ─────────────────────────────

  it("dismissed repo IDs are excluded from the listing (kind='repo')", async () => {
    mockPrisma.coverageGapDismissal.findMany.mockResolvedValue([
      { kind: "repo", subjectId: "r-silenced" },
    ]);
    mockPrisma.repository.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });

    // The repository query's `notIn` exclusion includes the dismissed repo.
    const findArg = mockPrisma.repository.findMany.mock.calls[0]![0] as {
      where: { id?: { notIn: string[] } };
    };
    expect(findArg.where.id?.notIn).toContain("r-silenced");
    await app.close();
  });

  it("dismissed space IDs are filtered out of the response (kind='space')", async () => {
    mockPrisma.coverageGapDismissal.findMany.mockResolvedValue([
      { kind: "space", subjectId: "spc-silenced" },
    ]);
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "spc-silenced", confluenceSpaceId: "x", key: "OFF", name: "Silenced" },
      { id: "spc-visible", confluenceSpaceId: "y", key: "ON", name: "Visible" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRows = body.services.filter((s: { kind: string }) => s.kind === "space");
    expect(spaceRows).toHaveLength(1);
    expect(spaceRows[0].id).toBe("spc-visible");
  });

  it("repo dismissal does NOT hide a space with the same id (kind discrimination)", async () => {
    // Defensive: a repoId and spaceId could collide as strings. The
    // dismissal must filter by (kind, subjectId), not subjectId alone.
    mockPrisma.coverageGapDismissal.findMany.mockResolvedValue([
      { kind: "repo", subjectId: "shared-id" },
    ]);
    mockPrisma.confluenceSpace.findMany.mockResolvedValue([
      { id: "shared-id", confluenceSpaceId: "x", key: "K", name: "N" },
    ]);
    mockPrisma.confluencePage.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/freshness/undocumented" });
    const body = JSON.parse(res.body);
    const spaceRows = body.services.filter((s: { kind: string }) => s.kind === "space");
    // Space row still surfaces — only the repo dismissal applied.
    expect(spaceRows).toHaveLength(1);
    expect(spaceRows[0].id).toBe("shared-id");
  });
});

describe("POST /api/v1/freshness/coverage-gaps/dismiss", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
    mockPrisma.coverageGapDismissal.upsert.mockResolvedValue({ id: "dis-1" });
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/freshness/coverage-gaps/dismiss",
      payload: { kind: "repo", subjectId: "r-1" },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("upserts a CoverageGapDismissal with the user's clerk id and the org from middleware", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/freshness/coverage-gaps/dismiss",
      payload: { kind: "repo", subjectId: "r-1", reason: "internal-only" },
    });
    expect(res.statusCode).toBe(202);
    expect(mockPrisma.coverageGapDismissal.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          orgId_kind_subjectId: {
            orgId: "org-1",
            kind: "repo",
            subjectId: "r-1",
          },
        },
        create: expect.objectContaining({
          orgId: "org-1",
          kind: "repo",
          subjectId: "r-1",
          reason: "internal-only",
          dismissedByClerkUserId: MOCK_USER_ID,
        }),
      }),
    );
    await app.close();
  });

  it("rejects unknown kinds with a Zod validation error (regression guard for the enum)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/freshness/coverage-gaps/dismiss",
      payload: { kind: "made_up_kind", subjectId: "x" },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    expect(mockPrisma.coverageGapDismissal.upsert).not.toHaveBeenCalled();
    await app.close();
  });

  it("re-dismissing the same (kind, subjectId) is idempotent (uses upsert.update branch)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "POST",
      url: "/api/v1/freshness/coverage-gaps/dismiss",
      payload: { kind: "space", subjectId: "spc-1" },
    });
    // The upsert call's `update` branch refreshes actor+timestamp so the
    // audit log reflects the latest decision-maker even on re-dismiss.
    const call = mockPrisma.coverageGapDismissal.upsert.mock.calls[0]![0] as {
      update: { dismissedByClerkUserId: string; dismissedAt: Date };
    };
    expect(call.update.dismissedByClerkUserId).toBe(MOCK_USER_ID);
    expect(call.update.dismissedAt).toBeInstanceOf(Date);
    await app.close();
  });

  it("trims oversize reason via the 500-char Zod max (defense vs unbounded payloads)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const oversize = "x".repeat(501);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/freshness/coverage-gaps/dismiss",
      payload: { kind: "repo", subjectId: "r-1", reason: oversize },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    expect(mockPrisma.coverageGapDismissal.upsert).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("DELETE /api/v1/freshness/coverage-gaps/dismiss/:kind/:subjectId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
    mockPrisma.coverageGapDismissal.deleteMany.mockResolvedValue({ count: 1 });
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({
      method: "DELETE",
      url: "/api/v1/freshness/coverage-gaps/dismiss/repo/r-1",
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("deletes the dismissal scoped to (orgId, kind, subjectId)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "DELETE",
      url: "/api/v1/freshness/coverage-gaps/dismiss/repo/r-1",
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.coverageGapDismissal.deleteMany).toHaveBeenCalledWith({
      where: { orgId: "org-1", kind: "repo", subjectId: "r-1" },
    });
    await app.close();
  });

  it("idempotent: returns 200 even when no dismissal existed (deleteMany count=0)", async () => {
    mockPrisma.coverageGapDismissal.deleteMany.mockResolvedValue({ count: 0 });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "DELETE",
      url: "/api/v1/freshness/coverage-gaps/dismiss/space/spc-not-found",
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("rejects an invalid kind (URL-level validation)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "DELETE",
      url: "/api/v1/freshness/coverage-gaps/dismiss/banana/x",
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.coverageGapDismissal.deleteMany).not.toHaveBeenCalled();
    await app.close();
  });
});
