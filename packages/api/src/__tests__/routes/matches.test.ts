import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn() },
  docCodeMatch: {
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
  },
  matchDecisionLog: { create: vi.fn() },
  confluencePage: { findFirst: vi.fn() },
}));

const queueMock = vi.hoisted(() => ({ add: vi.fn(), close: vi.fn() }));

const sharedHelpers = vi.hoisted(() => ({
  approveMatch: vi.fn(),
  rejectMatch: vi.fn(),
  deferMatch: vi.fn(),
  editMatch: vi.fn(),
  reviveMatch: vi.fn(),
  unconfirmMatch: vi.fn(),
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

vi.mock("@antatlas/shared", async () => {
  const actual = await vi.importActual<typeof import("@antatlas/shared")>("@antatlas/shared");
  return {
    ...actual,
    approveMatch: sharedHelpers.approveMatch,
    rejectMatch: sharedHelpers.rejectMatch,
    deferMatch: sharedHelpers.deferMatch,
    editMatch: sharedHelpers.editMatch,
    reviveMatch: sharedHelpers.reviveMatch,
    unconfirmMatch: sharedHelpers.unconfirmMatch,
  };
});

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => queueMock),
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

const baseMatch = {
  id: "match-1",
  orgId: "org-1",
  docSourceId: "ds-1",
  status: "needs_review",
  repoId: "repo-1",
  specId: null,
  serviceId: null,
  signals: [
    {
      type: "repo_url",
      source: "regex",
      value: "github.com/acme/api",
      weight: 1.0,
      evidenceText: "https://github.com/acme/api",
      evidenceLocation: "content:0-30",
      createdAt: new Date(),
    },
  ],
  repo: { id: "repo-1", name: "api", fullName: "acme/api" },
  spec: null,
  service: null,
  freshnessStates: [],
};

function setupAuth() {
  mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
}

describe("GET /api/v1/matches/:id/evidence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns evidence DTO shaped for the UI", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue(baseMatch);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.matchId).toBe("match-1");
    expect(body.docSourceId).toBe("ds-1");
    expect(body.status).toBe("needs_review");
    expect(body.target).toEqual({
      kind: "repo",
      id: "repo-1",
      name: "acme/api",
      url: "https://github.com/acme/api",
    });
    expect(body.signals).toHaveLength(1);
    expect(body.signals[0].type).toBe("repo_url");
    // freshness withheld for non-trusted statuses
    expect(body.freshness).toBeNull();
    await app.close();
  });

  it("exposes freshness only for auto_linked/confirmed statuses", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue({
      ...baseMatch,
      status: "auto_linked",
      freshnessStates: [{ state: "fresh", reason: "doc updated", computedAt: new Date() }],
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });

    const body = JSON.parse(res.body);
    expect(body.freshness).toEqual({ state: "fresh", reason: "doc updated" });
    await app.close();
  });

  it("withholds freshness for needs_review even if a row exists", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue({
      ...baseMatch,
      status: "needs_review",
      freshnessStates: [{ state: "stale", reason: "x", computedAt: new Date() }],
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });

    const body = JSON.parse(res.body);
    expect(body.freshness).toBeNull();
    await app.close();
  });

  it("resolves a spec target when the match links to a spec (T6)", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue({
      ...baseMatch,
      repoId: null,
      repo: null,
      specId: "spec-1",
      spec: { id: "spec-1", title: "Payments OpenAPI", source: "github", externalId: "openapi.yaml" },
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });

    const body = JSON.parse(res.body);
    expect(body.target).toEqual({
      kind: "spec",
      id: "spec-1",
      name: "Payments OpenAPI",
      url: null,
    });
    await app.close();
  });

  it("404s when match belongs to a different org", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue({ ...baseMatch, orgId: "other-org" });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });

    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("404s when match does not exist", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/missing/evidence" });

    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe("POST /api/v1/matches/:id/{approve,reject,defer,edit}", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue(baseMatch);
    sharedHelpers.approveMatch.mockResolvedValue({ ...baseMatch, status: "confirmed" });
    sharedHelpers.rejectMatch.mockResolvedValue({ ...baseMatch, status: "rejected" });
    sharedHelpers.deferMatch.mockResolvedValue({ ...baseMatch, status: "deferred" });
    sharedHelpers.editMatch.mockResolvedValue({ ...baseMatch, status: "confirmed", repoId: "repo-99" });
    sharedHelpers.reviveMatch.mockResolvedValue({ ...baseMatch, status: "needs_review" });
    sharedHelpers.unconfirmMatch.mockResolvedValue({ ...baseMatch, status: "needs_review" });
  });

  it("approve calls approveMatch with the user/org/match ids", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/approve",
      payload: { reason: "looks right" },
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.approveMatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        matchId: "match-1",
        orgId: "org-1",
        userId: MOCK_USER_ID,
        reason: "looks right",
      }),
    );
    await app.close();
  });

  it("reject requires a reason", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/reject",
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    expect(sharedHelpers.rejectMatch).not.toHaveBeenCalled();
    await app.close();
  });

  it("reject with reason calls rejectMatch", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/reject",
      payload: { reason: "wrong repo" },
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.rejectMatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ matchId: "match-1", reason: "wrong repo" }),
    );
    await app.close();
  });

  it("defer calls deferMatch", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/defer",
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.deferMatch).toHaveBeenCalled();
    await app.close();
  });

  it("revive calls reviveMatch with the user/org/match ids (RA-2 — Defer toast Undo)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/revive",
      payload: { reason: "undo" },
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.reviveMatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        matchId: "match-1",
        orgId: "org-1",
        userId: MOCK_USER_ID,
        reason: "undo",
      }),
    );
    await app.close();
  });

  // P2.2 — drawer-only "Re-open for review" affordance. confirmed is otherwise
  // HUMAN_LOCKED; unconfirmMatch is the single deliberate path back to
  // needs_review. Status gating lives in the shared helper (verified there);
  // the route is a thin wrapper that forwards the user/org/match context.
  it("unconfirm calls unconfirmMatch with the user/org/match ids", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/unconfirm",
      payload: { reason: "re-open: target is wrong" },
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.unconfirmMatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        matchId: "match-1",
        orgId: "org-1",
        userId: MOCK_USER_ID,
        reason: "re-open: target is wrong",
      }),
    );
    await app.close();
  });

  it("unconfirm forwards an empty body (reason is optional)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/unconfirm",
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.unconfirmMatch).toHaveBeenCalled();
    await app.close();
  });

  it("edit retargets to a different repo", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/edit",
      payload: { target: { kind: "repo", id: "repo-99" }, reason: "actually it's the other repo" },
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.editMatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        matchId: "match-1",
        repoId: "repo-99",
        specId: null,
        serviceId: null,
        reason: "actually it's the other repo",
      }),
    );
    await app.close();
  });

  it("edit retargets to a spec (T6 — Spec FK exists; ingestion deferred)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/edit",
      payload: { target: { kind: "spec", id: "spec-7" }, reason: "spec match" },
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.editMatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        matchId: "match-1",
        repoId: null,
        specId: "spec-7",
        serviceId: null,
        reason: "spec match",
      }),
    );
    await app.close();
  });

  it("edit rejects an invalid kind", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/edit",
      payload: { target: { kind: "team", id: "x" }, reason: "no" },
    });

    expect(res.statusCode).toBe(400);
    await app.close();
  });

  // B4.5 — after a successful edit, the route dispatches a targeted
  // computeFreshness for the affected page so the dashboard reflects the new
  // target (or the trust-gate flip from needs_review/auto_linked → confirmed)
  // without waiting for the next org-wide sync.
  describe("B4.5 — edit dispatches a targeted computeFreshness", () => {
    it("queues COMPUTE_FRESHNESS scoped to the page tied to the edited match", async () => {
      mockPrisma.confluencePage.findFirst.mockResolvedValue({ id: "page-7" });
      mockPrisma.docCodeMatch.findUnique.mockResolvedValue({
        ...baseMatch,
        status: "confirmed",
        repoId: "repo-99",
        repo: { id: "repo-99", name: "billing", fullName: "acme/billing" },
      });

      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/matches/match-1/edit",
        payload: { target: { kind: "repo", id: "repo-99" }, reason: "wrong repo" },
      });

      expect(res.statusCode).toBe(200);
      expect(mockPrisma.confluencePage.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { docSourceId: "ds-1" } }),
      );
      expect(queueMock.add).toHaveBeenCalledWith(
        "compute-freshness",
        expect.objectContaining({ orgId: "org-1", pageIds: ["page-7"] }),
        expect.objectContaining({ jobId: "computeFreshness_org-1_page-7" }),
      );
      await app.close();
    });

    it("skips the queue dispatch when no page is tied to the docSource (e.g. raw spec match)", async () => {
      mockPrisma.confluencePage.findFirst.mockResolvedValue(null);
      mockPrisma.docCodeMatch.findUnique.mockResolvedValue({
        ...baseMatch,
        status: "confirmed",
        repoId: null,
        repo: null,
        specId: "spec-9",
        spec: { id: "spec-9", title: "Billing API", source: "github", externalId: "openapi.yaml" },
      });

      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/matches/match-1/edit",
        payload: { target: { kind: "spec", id: "spec-9" }, reason: "spec target" },
      });

      expect(res.statusCode).toBe(200);
      expect(queueMock.add).not.toHaveBeenCalled();
      await app.close();
    });

    it("does NOT dispatch a targeted compute on approve/reject/defer (only edit)", async () => {
      // Edit is the only review action that can change the target file. The
      // others can change trust state but the freshness inputs (file commits)
      // stay identical, so the next scheduled compute is sufficient. Pinning
      // this here so a later well-meaning generalization doesn't quietly turn
      // approve into a queue-storm vector.
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      await app.inject({
        method: "POST",
        url: "/api/v1/matches/match-1/approve",
        payload: { reason: "ok" },
      });
      await app.inject({
        method: "POST",
        url: "/api/v1/matches/match-1/reject",
        payload: { reason: "wrong" },
      });
      await app.inject({
        method: "POST",
        url: "/api/v1/matches/match-1/defer",
        payload: {},
      });

      expect(queueMock.add).not.toHaveBeenCalled();
      await app.close();
    });
  });
});

// ── N5: Review queue listing ────────────────────────────────────────────

describe("GET /api/v1/matches (review queue)", () => {
  const baseListMatch = {
    id: "match-1",
    orgId: "org-1",
    status: "needs_review" as const,
    score: 65,
    decidedAt: new Date("2026-04-20T12:00:00.000Z"),
    updatedAt: new Date("2026-04-20T12:00:00.000Z"),
    docSourceId: "ds-1",
    docSource: {
      id: "ds-1",
      title: "Payments API Reference",
      url: "https://acme.atlassian.net/wiki/spaces/API/pages/cf-1",
      provider: "confluence",
    },
    repoId: "repo-1",
    repo: { id: "repo-1", name: "api", fullName: "acme/api" },
    specId: null,
    spec: null,
    serviceId: null,
    service: null,
    signals: [{ type: "repo_url" }],
    decisionLogs: [] as Array<{ reason: string | null }>,
    _count: { signals: 3 },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("defaults to status=open (aggregated needs_review + auto_linked + unmapped) and returns enriched list rows", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(1);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([baseListMatch]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches" });

    expect(res.statusCode).toBe(200);
    expect(mockPrisma.docCodeMatch.count).toHaveBeenCalledWith({
      where: { orgId: "org-1", status: { in: ["needs_review", "auto_linked", "unmapped"] } },
    });
    const body = JSON.parse(res.body);
    expect(body.total).toBe(1);
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(50);
    expect(body.hasMore).toBe(false);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toEqual(
      expect.objectContaining({
        matchId: "match-1",
        status: "needs_review",
        score: 65,
        signalCount: 3,
        topSignalType: "repo_url",
        docSource: expect.objectContaining({ title: "Payments API Reference" }),
        target: expect.objectContaining({ kind: "repo", name: "acme/api" }),
      }),
    );
    await app.close();
  });

  it("scopes the query to the caller's org (no cross-tenant leakage)", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/matches" });

    expect(mockPrisma.docCodeMatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1", status: { in: ["needs_review", "auto_linked", "unmapped"] } },
      }),
    );
    await app.close();
  });

  // Backwards-compat: NR-1 deep-links and bookmarks may still hit
  // ?status=needs_review or ?status=unmapped. The route accepts them as the
  // raw enum value (single-status query) so old URLs keep working.
  it("accepts legacy single-status ?status=needs_review (no aggregation)", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/matches?status=needs_review" });

    expect(mockPrisma.docCodeMatch.count).toHaveBeenCalledWith({
      where: { orgId: "org-1", status: "needs_review" },
    });
    await app.close();
  });

  it("honors explicit status filter (e.g. confirmed)", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/matches?status=confirmed" });

    expect(mockPrisma.docCodeMatch.count).toHaveBeenCalledWith({
      where: { orgId: "org-1", status: "confirmed" },
    });
    await app.close();
  });

  // H1: ?status=trusted is now confirmed-only — auto_linked moved to Open
  // because the engine's guess still requires human ratification. Trusted is
  // a read-only human-locked audit pile.
  it("filters to confirmed only when status=trusted", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches?status=trusted" });

    expect(res.statusCode).toBe(200);
    expect(mockPrisma.docCodeMatch.count).toHaveBeenCalledWith({
      where: { orgId: "org-1", status: "confirmed" },
    });
    expect(mockPrisma.docCodeMatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1", status: "confirmed" },
      }),
    );
    await app.close();
  });

  // H3: ?status=archive is the third virtual status — aggregates rejected +
  // deferred into a single audit-history bucket. Mirrors the open-tab pattern.
  it("aggregates rejected + deferred when status=archive", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches?status=archive" });

    expect(res.statusCode).toBe(200);
    expect(mockPrisma.docCodeMatch.count).toHaveBeenCalledWith({
      where: { orgId: "org-1", status: { in: ["rejected", "deferred"] } },
    });
    expect(mockPrisma.docCodeMatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1", status: { in: ["rejected", "deferred"] } },
      }),
    );
    await app.close();
  });

  it("400s when status is not a valid MatchStatus", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches?status=bogus" });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.docCodeMatch.findMany).not.toHaveBeenCalled();
    await app.close();
  });

  // Server-side text search: ?q=foo runs ILIKE across the same columns the
  // table renders (doc title, repo name/fullName, spec title, service name).
  // Pushdown ensures the search applies to all paginated rows, not just the
  // 50 rows currently in the DOM.
  it("applies q as a case-insensitive OR across doc/target columns and combines with status", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/matches?q=payments" });

    expect(mockPrisma.docCodeMatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          orgId: "org-1",
          status: { in: ["needs_review", "auto_linked", "unmapped"] },
          OR: [
            { docSource: { title: { contains: "payments", mode: "insensitive" } } },
            { repo: { name: { contains: "payments", mode: "insensitive" } } },
            { repo: { fullName: { contains: "payments", mode: "insensitive" } } },
            { spec: { title: { contains: "payments", mode: "insensitive" } } },
            { service: { name: { contains: "payments", mode: "insensitive" } } },
          ],
        },
      }),
    );
    await app.close();
  });

  it("trims whitespace and ignores empty q", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    // %20%20 → "  " trims to empty → schema treats as missing → no OR clause.
    await app.inject({ method: "GET", url: "/api/v1/matches?q=%20%20" });

    expect(mockPrisma.docCodeMatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1", status: { in: ["needs_review", "auto_linked", "unmapped"] } },
      }),
    );
    await app.close();
  });

  it("400s when q exceeds the 200-char cap", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const long = "a".repeat(201);
    const res = await app.inject({ method: "GET", url: `/api/v1/matches?q=${long}` });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  // ─── Phase 3.5 — Coverage gaps deeplink: spaceId filter ───────────
  //
  // Coverage gaps' triage_backlog rows deeplink to /dashboard/review
  // with ?spaceId=:id. The route narrows the queue to matches whose
  // ConfluencePage lives in that space, via the
  // DocCodeMatch → DocSource → ConfluencePage → ConfluenceSpace chain.

  it("?spaceId=… narrows the where clause to matches in that ConfluenceSpace", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "GET",
      url: "/api/v1/matches?status=unmapped&spaceId=00000000-0000-0000-0000-000000000001",
    });

    expect(mockPrisma.docCodeMatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "unmapped",
          docSource: {
            is: {
              confluencePage: {
                is: { spaceId: "00000000-0000-0000-0000-000000000001" },
              },
            },
          },
        }),
      }),
    );
    await app.close();
  });

  it("spaceId composes with q (both filters apply)", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "GET",
      url: "/api/v1/matches?status=unmapped&spaceId=00000000-0000-0000-0000-000000000001&q=payments",
    });

    const findArg = mockPrisma.docCodeMatch.findMany.mock.calls[0]![0] as {
      where: {
        docSource?: { is: { confluencePage: { is: { spaceId: string } } } };
        OR?: unknown[];
      };
    };
    // Both filters present.
    expect(findArg.where.docSource?.is.confluencePage.is.spaceId).toBe(
      "00000000-0000-0000-0000-000000000001",
    );
    expect(findArg.where.OR).toBeDefined();
    expect(findArg.where.OR!.length).toBeGreaterThan(0);
    await app.close();
  });

  it("rejects a non-uuid spaceId at Zod validation (defends against bad URLs)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/matches?spaceId=not-a-uuid",
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.docCodeMatch.findMany).not.toHaveBeenCalled();
    await app.close();
  });

  it("spaceId composes with status=archive (status IN [rejected, deferred] + space filter)", async () => {
    // archive uses a different statusWhere shape (status: { in: [...] })
    // than the simple-status branch (status: 'unmapped'). The
    // composition pattern { ...statusWhere, ...spaceWhere } must
    // hold across both shapes, otherwise spaceId would silently
    // drop on the archive tab.
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "GET",
      url: "/api/v1/matches?status=archive&spaceId=00000000-0000-0000-0000-000000000001",
    });

    const findArg = mockPrisma.docCodeMatch.findMany.mock.calls[0]![0] as {
      where: {
        status?: { in?: string[] };
        docSource?: { is: { confluencePage: { is: { spaceId: string } } } };
      };
    };
    expect(findArg.where.status?.in).toEqual(
      expect.arrayContaining(["rejected", "deferred"]),
    );
    expect(findArg.where.docSource?.is.confluencePage.is.spaceId).toBe(
      "00000000-0000-0000-0000-000000000001",
    );
    await app.close();
  });

  // ─── Repo-diagnostics deeplink: repoId filter ─────────────────────
  //
  // The repo-diagnostics page deeplinks to /dashboard/review?repoId=:id
  // when a repo has needs_review matches blocking proposals. The route
  // narrows the queue to matches whose target repository is this one.

  it("?repoId=… narrows the where clause to matches with that repoId", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "GET",
      url: "/api/v1/matches?status=needs_review&repoId=00000000-0000-0000-0000-0000000000aa",
    });

    expect(mockPrisma.docCodeMatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "needs_review",
          repoId: "00000000-0000-0000-0000-0000000000aa",
        }),
      }),
    );
    await app.close();
  });

  it("repoId composes with q (both filters apply)", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(0);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "GET",
      url: "/api/v1/matches?status=open&repoId=00000000-0000-0000-0000-0000000000aa&q=payments",
    });

    const findArg = mockPrisma.docCodeMatch.findMany.mock.calls[0]![0] as {
      where: { repoId?: string; OR?: unknown[] };
    };
    expect(findArg.where.repoId).toBe("00000000-0000-0000-0000-0000000000aa");
    expect(findArg.where.OR).toBeDefined();
    expect(findArg.where.OR!.length).toBeGreaterThan(0);
    await app.close();
  });

  it("rejects a non-uuid repoId at Zod validation", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/matches?repoId=not-a-uuid",
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.docCodeMatch.findMany).not.toHaveBeenCalled();
    await app.close();
  });

  it("paginates with skip/take and reports hasMore correctly", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(125);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue(Array.from({ length: 50 }, (_, i) => ({
      ...baseListMatch,
      id: `match-${i + 51}`,
    })));

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/matches?page=2&pageSize=50",
    });

    expect(res.statusCode).toBe(200);
    expect(mockPrisma.docCodeMatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 50, take: 50 }),
    );
    const body = JSON.parse(res.body);
    expect(body.page).toBe(2);
    expect(body.pageSize).toBe(50);
    expect(body.total).toBe(125);
    // page 2 covers rows 51-100; 25 more remain on page 3
    expect(body.hasMore).toBe(true);
    await app.close();
  });

  it("clamps pageSize to 100 (rejects 999)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches?pageSize=999" });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("returns null topSignalType when a match has no signals yet", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(1);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([
      { ...baseListMatch, signals: [], _count: { signals: 0 } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches" });

    const body = JSON.parse(res.body);
    expect(body.items[0].topSignalType).toBeNull();
    expect(body.items[0].signalCount).toBe(0);
    await app.close();
  });

  // P3 — Archive rows surface the most recent decision reason inline so the
  // reviewer can scan "why was this rejected/deferred" without opening the
  // drawer. The route always populates the field; FE conditions on tab.
  it("includes lastDecisionReason from the most recent decision log", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(1);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([
      {
        ...baseListMatch,
        status: "rejected",
        decisionLogs: [{ reason: "Duplicate of acme/api#42" }],
      },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches?status=archive" });

    expect(res.statusCode).toBe(200);
    expect(mockPrisma.docCodeMatch.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          decisionLogs: {
            orderBy: { decidedAt: "desc" },
            take: 1,
            select: { reason: true },
          },
        }),
      }),
    );
    const body = JSON.parse(res.body);
    expect(body.items[0].lastDecisionReason).toBe("Duplicate of acme/api#42");
    await app.close();
  });

  it("returns null lastDecisionReason when the match has no decision log yet", async () => {
    mockPrisma.docCodeMatch.count.mockResolvedValue(1);
    mockPrisma.docCodeMatch.findMany.mockResolvedValue([baseListMatch]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches" });

    const body = JSON.parse(res.body);
    expect(body.items[0].lastDecisionReason).toBeNull();
    await app.close();
  });
});

// ── Queue reconciliation: /api/v1/matches/queue/summary ────────────────────
//
// Single source of truth for the Freshness page's "Needs review" badge AND the
// Review Queue tab counts. The 14-vs-0 incident (org had 0 needs_review and 14
// unmapped; Freshness conflated both into "14" while Review Queue filtered
// strictly to needs_review) is what motivated this contract.
//
// Invariant: tabs.open === buckets.needs_review + buckets.auto_linked +
// buckets.unmapped. auto_linked joined the gate because the engine's high-
// confidence guess still requires human ratification before it counts as
// trusted; only `confirmed` (human-locked) is read-only audit.

describe("GET /api/v1/matches/queue/summary (canonical bucket reconciliation)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/queue/summary" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("scopes the groupBy to the caller's org", async () => {
    mockPrisma.docCodeMatch.groupBy.mockResolvedValue([]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/matches/queue/summary" });
    expect(mockPrisma.docCodeMatch.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: "org-1" } }),
    );
    await app.close();
  });

  it("returns zeroed buckets for an inbox-zero org", async () => {
    mockPrisma.docCodeMatch.groupBy.mockResolvedValue([]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/queue/summary" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      buckets: {
        needs_review: 0,
        auto_linked: 0,
        unmapped: 0,
        confirmed: 0,
        rejected: 0,
        deferred: 0,
      },
      tabs: { open: 0, trusted: 0, archive: 0 },
    });
    await app.close();
  });

  // Pins the fix to the original incident.
  it("collapses needs_review + auto_linked + unmapped into tabs.open (14-vs-0 regression net)", async () => {
    mockPrisma.docCodeMatch.groupBy.mockResolvedValue([
      { status: "needs_review", _count: { _all: 0 } },
      { status: "unmapped", _count: { _all: 14 } },
      { status: "auto_linked", _count: { _all: 3 } },
      { status: "confirmed", _count: { _all: 1 } },
      { status: "deferred", _count: { _all: 1 } },
    ]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/queue/summary" });
    const body = JSON.parse(res.body);
    // 0 needs_review + 3 auto_linked + 14 unmapped = 17 awaiting human action.
    expect(body.tabs.open).toBe(17);
    expect(body.buckets).toEqual({
      needs_review: 0,
      auto_linked: 3,
      unmapped: 14,
      confirmed: 1,
      rejected: 0,
      deferred: 1,
    });
    expect(body.tabs.trusted).toBe(1);
    expect(body.tabs.archive).toBe(1);
    expect(body.tabs.open).toBe(
      body.buckets.needs_review + body.buckets.auto_linked + body.buckets.unmapped,
    );
    await app.close();
  });

  it("surfaces only confirmed as tabs.trusted (read-only audit; auto_linked counts toward tabs.open)", async () => {
    mockPrisma.docCodeMatch.groupBy.mockResolvedValue([
      { status: "auto_linked", _count: { _all: 99 } },
      { status: "confirmed", _count: { _all: 7 } },
      { status: "needs_review", _count: { _all: 2 } },
    ]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/queue/summary" });
    const body = JSON.parse(res.body);
    // 2 needs_review + 99 auto_linked = 101 awaiting human action.
    expect(body.tabs.open).toBe(101);
    expect(body.buckets).toEqual({
      needs_review: 2,
      auto_linked: 99,
      unmapped: 0,
      confirmed: 7,
      rejected: 0,
      deferred: 0,
    });
    expect(body.tabs.trusted).toBe(7);
    // Trusted (confirmed only) must NOT pollute tabs.open.
    expect(body.tabs.open).toBe(
      body.buckets.needs_review + body.buckets.auto_linked + body.buckets.unmapped,
    );
    await app.close();
  });
});

// S2.4-extension — requireRole("Approver") gating on the six matches.ts
// write routes. A Viewer must hit 403 before the underlying mutation runs;
// otherwise the Review queue is a hole around the otherwise-enforced role
// model.
describe("requireRole — Viewer is blocked on every matches.ts write route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([
      {
        ...MOCK_ORG,
        members: [{ role: "Viewer", joinedAt: new Date(), clerkUserId: "test" }],
      },
    ]);
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue(baseMatch);
  });

  const cases = [
    { url: "/api/v1/matches/match-1/approve", payload: { reason: "x" }, helper: "approveMatch" },
    { url: "/api/v1/matches/match-1/reject", payload: { reason: "x" }, helper: "rejectMatch" },
    { url: "/api/v1/matches/match-1/defer", payload: {}, helper: "deferMatch" },
    { url: "/api/v1/matches/match-1/revive", payload: {}, helper: "reviveMatch" },
    { url: "/api/v1/matches/match-1/unconfirm", payload: {}, helper: "unconfirmMatch" },
    {
      url: "/api/v1/matches/match-1/edit",
      payload: { target: { kind: "repo", id: "r" }, reason: "x" },
      helper: "editMatch",
    },
  ] as const;

  for (const c of cases) {
    it(`POST ${c.url} → 403 INSUFFICIENT_ROLE, helper not invoked`, async () => {
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "POST", url: c.url, payload: c.payload });

      expect(res.statusCode).toBe(403);
      const body = res.json();
      expect(body.error).toBe("INSUFFICIENT_ROLE");
      expect(body.required).toBe("Approver");
      expect(body.actual).toBe("Viewer");
      expect(sharedHelpers[c.helper]).not.toHaveBeenCalled();
      await app.close();
    });
  }

  it("Approver IS allowed (sanity check the gate is role-conditional, not blanket-off)", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([
      {
        ...MOCK_ORG,
        members: [{ role: "Approver", joinedAt: new Date(), clerkUserId: "test" }],
      },
    ]);
    sharedHelpers.approveMatch.mockResolvedValue({ ...baseMatch, status: "confirmed" });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/approve",
      payload: { reason: "ok" },
    });
    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.approveMatch).toHaveBeenCalled();
    await app.close();
  });
});
