import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
  confluenceConnection: { findFirst: vi.fn(), findUnique: vi.fn(), upsert: vi.fn() },
  confluenceSpace: { findMany: vi.fn() },
  // stubs for other routes
  repository: { findMany: vi.fn(), findFirst: vi.fn() },
  gitHubConnection: { findFirst: vi.fn(), upsert: vi.fn(), findUnique: vi.fn() },
  freshnessScore: { groupBy: vi.fn(), findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
  confluencePage: { findMany: vi.fn() },
  file: { findMany: vi.fn() },
  serviceNode: { findMany: vi.fn(), findFirst: vi.fn() },
  serviceEdge: { findMany: vi.fn() },
  trailEvent: { findMany: vi.fn(), findFirst: vi.fn() },
  slackConnection: { upsert: vi.fn(), findFirst: vi.fn() },
  champion: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "job-1" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: mockQueueAdd, close: vi.fn() })),
}));

const redisMock = vi.hoisted(() => ({
  setex: vi.fn().mockResolvedValue("OK"),
  get: vi.fn(),
  del: vi.fn().mockResolvedValue(1),
  set: vi.fn(),
  quit: vi.fn(),
}));
vi.mock("ioredis", () => ({
  default: vi.fn(() => redisMock),
  Redis: vi.fn(() => redisMock),
}));

// Mock confluence service functions that make external HTTP calls
vi.mock("../../services/confluence.service.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../services/confluence.service.js")>();
  return {
    ...real,
    exchangeCodeForTokens: vi.fn(),
    getCloudId: vi.fn(),
  };
});

// ATL-058 — RefreshLifecycle singleton mocked so /status tests can shape
// the projected chain state (stage/startedAt/finishedAt/error/cancelRequestedAt)
// without wiring up the underlying `sync_jobs` reads.
const mockRefreshLifecycle = vi.hoisted(() => ({
  start: vi.fn(),
  cancel: vi.fn(),
  advance: vi.fn(),
  finish: vi.fn(),
  reconcile: vi.fn(),
  getStatus: vi.fn(),
}));
vi.mock("../../lib/refreshLifecycle.js", () => ({
  refreshLifecycle: mockRefreshLifecycle,
}));

// Default idle ChainStatus used by every /status test that doesn't
// override. Mirrors `RefreshLifecycle.getStatus` when no `sync_jobs`
// row exists for the org.
const IDLE_CHAIN_STATUS = {
  stage: "idle" as const,
  progress: 0,
  startedAt: null,
  finishedAt: null,
  cancelRequestedAt: null,
  error: null,
  syncJobId: null,
};

import { buildTestServer } from "../helpers/testServer.js";
import { exchangeCodeForTokens, getCloudId } from "../../services/confluence.service.js";

const MOCK_USER_ID = "user_test123";
const MOCK_ORG = {
  id: "org-1",
  name: "Acme",
  clerkOrgId: null,
  createdByClerkUserId: MOCK_USER_ID,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const MOCK_CONNECTION = {
  id: "cf-conn-1",
  orgId: "org-1",
  cloudId: "cloud-abc",
  siteUrl: "https://acme.atlassian.net",
  lastSyncedAt: new Date("2026-03-01T00:00:00Z"),
  createdAt: new Date(),
  updatedAt: new Date(),
};

function setupOrg() {
  mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
}

// ─── Auth URL ────────────────────────────────────────────────────────────────

describe("GET /api/v1/confluence/auth-url", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrg(); });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/auth-url" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns an Atlassian OAuth URL and stores state in Redis", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/auth-url" });

    expect(res.statusCode).toBe(200);
    const { url } = JSON.parse(res.body);
    expect(url).toContain("auth.atlassian.com/authorize");
    expect(url).toContain("client_id=confluence_client_id");
    // A4 post-review — state is JSON-encoded so it can't collide with
    // any future delimiter Clerk might adopt in user ids.
    expect(redisMock.setex).toHaveBeenCalledWith(
      expect.stringContaining("confluence_state:"),
      600,
      JSON.stringify({ userId: MOCK_USER_ID, orgId: "org-1" }),
    );
    await app.close();
  });
});

// ─── Status ──────────────────────────────────────────────────────────────────

describe("GET /api/v1/confluence/status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // ATL-058 — default: chain idle. Per-test overrides simulate
    // in-flight / dropped / cancelling chains.
    mockRefreshLifecycle.getStatus.mockResolvedValue(IDLE_CHAIN_STATUS);
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns connected: false when no org exists", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(null);
    mockPrisma.organization.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).connected).toBe(false);
    await app.close();
  });

  it("returns connected: false when no Confluence connection", async () => {
    setupOrg();
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).connected).toBe(false);
    await app.close();
  });

  it("returns connected: true with siteUrl and lastSyncedAt", async () => {
    setupOrg();
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(MOCK_CONNECTION);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.connected).toBe(true);
    expect(body.siteUrl).toBe("https://acme.atlassian.net");
    expect(body.lastSyncedAt).toBeDefined();
    await app.close();
  });

  // ATL-058 — sync chain state now lives in `sync_jobs` and is projected
  // via RefreshLifecycle.getStatus. The wire shape stays compatible for
  // the frontend; three legacy fields (syncErrorSummary, syncDroppedAt,
  // syncDroppedReason) are explicitly nulled because ChainStatus has no
  // direct equivalent (a 'dropped' chain surfaces as
  // stage='dropped' + finishedAt + error instead).
  it("projects RefreshLifecycle.getStatus into the legacy sync* wire fields", async () => {
    setupOrg();
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(MOCK_CONNECTION);
    const startedAt = new Date("2026-05-14T10:00:00Z");
    const finishedAt = new Date("2026-05-14T10:05:00Z");
    mockRefreshLifecycle.getStatus.mockResolvedValue({
      stage: "done",
      progress: 100,
      startedAt,
      finishedAt,
      cancelRequestedAt: null,
      error: null,
      syncJobId: "sj-1",
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.syncStage).toBe("done");
    expect(body.syncStartedAt).toBe(startedAt.toISOString());
    expect(body.syncFinishedAt).toBe(finishedAt.toISOString());
    expect(body.syncError).toBeNull();
    expect(body.syncCancelRequestedAt).toBeNull();
    // Retired fields explicitly nulled — see route comment for rationale.
    expect(body.syncErrorSummary).toBeNull();
    expect(body.syncDroppedAt).toBeNull();
    expect(body.syncDroppedReason).toBeNull();
    expect(mockRefreshLifecycle.getStatus).toHaveBeenCalledWith("org-1");
    await app.close();
  });

  // ATL-058 — silent-drop visibility (was P0 2026-05-14). The 'dropped'
  // signal used to live on dedicated ConfluenceConnection columns
  // (syncDroppedAt + syncDroppedReason); after ATL-058 it collapses into
  // ChainStatus.stage === 'dropped' + finishedAt + error. The route
  // still nulls syncDroppedAt / syncDroppedReason in the response — the
  // frontend banner already keys on syncStage === 'dropped' (see
  // antatlas-app/src/pages/FreshnessPage.tsx; a follow-up cleans the wire
  // shape after the UI migrates off the legacy keys).
  it("surfaces stage='dropped' + collapsed drop reason via syncError", async () => {
    setupOrg();
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(MOCK_CONNECTION);
    const droppedAt = new Date("2026-05-14T10:08:33.633Z");
    mockRefreshLifecycle.getStatus.mockResolvedValue({
      stage: "dropped",
      progress: 0,
      startedAt: new Date("2026-05-14T10:08:00Z"),
      finishedAt: droppedAt,
      cancelRequestedAt: null,
      error: "Lock busy after 13 retries (scope=doc-pipeline)",
      syncJobId: "sj-dropped",
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.syncStage).toBe("dropped");
    expect(body.syncFinishedAt).toBe(droppedAt.toISOString());
    expect(body.syncError).toBe(
      "Lock busy after 13 retries (scope=doc-pipeline)",
    );
    // Retired wire fields — graceful UI degradation (see route comment).
    expect(body.syncDroppedAt).toBeNull();
    expect(body.syncDroppedReason).toBeNull();
    await app.close();
  });

  // ATL-058 — per-page progress (syncPageTotal/syncPageProcessed) survives
  // on ConfluenceConnection. The cancel signal moved to sync_jobs and
  // surfaces via syncCancelRequestedAt projected from
  // ChainStatus.cancelRequestedAt.
  it("surfaces syncPageTotal + syncPageProcessed from ConfluenceConnection and syncCancelRequestedAt from RefreshLifecycle", async () => {
    setupOrg();
    const cancelRequestedAt = new Date("2026-05-14T10:30:00Z");
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({
      ...MOCK_CONNECTION,
      syncPageTotal: 26,
      syncPageProcessed: 14,
    });
    mockRefreshLifecycle.getStatus.mockResolvedValue({
      stage: "ingesting",
      progress: 14,
      startedAt: new Date("2026-05-14T10:25:00Z"),
      finishedAt: null,
      cancelRequestedAt,
      error: null,
      syncJobId: "sj-cancelling",
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.syncPageTotal).toBe(26);
    expect(body.syncPageProcessed).toBe(14);
    expect(body.syncCancelRequestedAt).toBe(cancelRequestedAt.toISOString());
    expect(body.syncStage).toBe("ingesting");
    await app.close();
  });

  // Sprint item 4 — multi-org: when Clerk reports an active org id, the
  // status endpoint must resolve THAT org, not the first one owned by the
  // Clerk user. Regression suite for the silent wrong-org payload that
  // multi-org Clerk users could otherwise hit.
  it("multi-org: resolves by Clerk-active orgId, not 'first org owned by user'", async () => {
    const CLERK_ORG_B = "clerk_org_B";
    const ORG_B = {
      ...MOCK_ORG,
      id: "org-B",
      name: "Beta Corp",
      clerkOrgId: CLERK_ORG_B,
    };
    const CONNECTION_B = {
      ...MOCK_CONNECTION,
      orgId: "org-B",
      siteUrl: "https://beta.atlassian.net",
    };
    // findFirst (the legacy fallback) would return ORG_A. The fix must
    // NOT call findFirst when clerkOrgId is set — it must go straight to
    // findUnique({ clerkOrgId }).
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    mockPrisma.organization.findUnique.mockResolvedValue(ORG_B);
    mockPrisma.organization.findFirst.mockResolvedValue({ ...ORG_B, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] });
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(CONNECTION_B);

    const app = await buildTestServer({
      getUserId: () => MOCK_USER_ID,
      getClerkOrgId: () => CLERK_ORG_B,
    });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.connected).toBe(true);
    expect(body.siteUrl).toBe("https://beta.atlassian.net");
    // Hard guarantee: the multi-org listing path (findMany) was not used.
    expect(mockPrisma.organization.findMany).not.toHaveBeenCalled();
    // A3 — resolver now uses findFirst with a relation filter requiring
    // an active OrganizationMember; verify the clerkOrgId was queried.
    expect(mockPrisma.organization.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ clerkOrgId: CLERK_ORG_B }),
      }),
    );
    expect(mockPrisma.confluenceConnection.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: "org-B" } }),
    );
    await app.close();
  });

  // Sprint item 3 — diagnostic endpoint. Verifies the four-way diff
  // classification against a stubbed Atlassian response, so the user can
  // verify "is my deleted space really still in the local DB" without SQL.
  describe("GET /api/v1/confluence/spaces/diagnostic", () => {
    let realFetch: typeof globalThis.fetch;
    beforeEach(() => {
      realFetch = globalThis.fetch;
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    function withFetchMock(handler: (url: string) => { ok: boolean; status?: number; body: unknown }) {
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
        const url = typeof input === "string" ? input : input.toString();
        const r = handler(url);
        return {
          ok: r.ok,
          status: r.status ?? (r.ok ? 200 : 500),
          json: async () => r.body,
        } as Response;
      }) as typeof fetch;
    }
    const restoreFetch = () => { globalThis.fetch = realFetch; };

    // Auth + org guards. The diagnostic endpoint sits behind both
    // `authenticate` and `orgContext`, mirroring every other inside-this-block
    // route. Without these guards an unauthenticated caller could probe DB
    // shape via the response, and an unmapped-org caller could 500 on a null
    // request.org. Both are easy regressions; both are blocked by these tests.
    it("returns 401 without auth", async () => {
      const app = await buildTestServer({ getUserId: () => null });
      const res = await app.inject({ method: "GET", url: "/api/v1/confluence/spaces/diagnostic" });
      expect(res.statusCode).toBe(401);
      await app.close();
    });

    it("returns 404 ORG_NOT_FOUND when the user has no Organization (orgContext miss)", async () => {
      // No clerkOrgId → falls through to findFirst → returns null → orgContext 404s.
      mockPrisma.organization.findFirst.mockResolvedValue(null);
    mockPrisma.organization.findMany.mockResolvedValue([]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/confluence/spaces/diagnostic" });
      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.body).error).toBe("ORG_NOT_FOUND");
      // CRITICAL: must not have proceeded to the connection lookup or Atlassian.
      expect(mockPrisma.confluenceConnection.findUnique).not.toHaveBeenCalled();
      await app.close();
    });

    it("returns 404 when there is no Confluence connection for the org", async () => {
      setupOrg();
      mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);

      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/confluence/spaces/diagnostic",
      });
      expect(res.statusCode).toBe(404);
      await app.close();
    });

    it("returns 503 TOKEN_EXPIRED instead of hitting Atlassian when the token is past expiry", async () => {
      setupOrg();
      mockPrisma.confluenceConnection.findUnique.mockResolvedValue({
        cloudId: "cloud-x",
        accessToken: "irrelevant",
        tokenExpiresAt: new Date(Date.now() - 5 * 60_000), // 5min in the past
      });

      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/confluence/spaces/diagnostic",
      });
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).error).toBe("TOKEN_EXPIRED");
      await app.close();
    });

    it("classifies spaces into upstreamOnly / localOnly / renamed correctly", async () => {
      setupOrg();
      // Use a real encrypted token so decrypt() succeeds — the test setup
      // sets ENCRYPTION_KEY to 64 hex chars so encrypt() works synchronously.
      const { encrypt } = await import("@antatlas/shared");
      const ENC_KEY = "a".repeat(64);
      mockPrisma.confluenceConnection.findUnique.mockResolvedValue({
        cloudId: "cloud-x",
        accessToken: encrypt("real-token", ENC_KEY),
        tokenExpiresAt: new Date(Date.now() + 60 * 60_000),
      });
      // Local has: sp-match (matches upstream), sp-renamed (upstream renamed it),
      // sp-localonly (deleted upstream — this is the case the user keeps hitting).
      mockPrisma.confluenceSpace.findMany.mockResolvedValue([
        { id: "db-1", confluenceSpaceId: "sp-match", key: "ENG", name: "Engineering" },
        { id: "db-2", confluenceSpaceId: "sp-renamed", key: "OLD", name: "Old Name" },
        { id: "db-3", confluenceSpaceId: "sp-localonly", key: "GONE", name: "Vladislav Ozinkovsky" },
      ]);
      // Upstream has: sp-match (same), sp-renamed (new key+name), sp-upstreamonly (brand new).
      withFetchMock(() => ({
        ok: true,
        body: {
          results: [
            { id: "sp-match", key: "ENG", name: "Engineering", type: "global", status: "current" },
            { id: "sp-renamed", key: "PLATFORM", name: "Platform Eng", type: "global", status: "current" },
            { id: "sp-upstreamonly", key: "NEW", name: "New space", type: "global", status: "current" },
          ],
          _links: {},
        },
      }));

      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/confluence/spaces/diagnostic",
      });
      restoreFetch();

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);

      // upstreamOnly: present upstream, missing locally — would be CREATED on next refresh.
      expect(body.upstreamOnly).toEqual([
        { confluenceSpaceId: "sp-upstreamonly", key: "NEW", name: "New space" },
      ]);
      // localOnly: present locally, missing upstream — would be DELETED on next refresh.
      // This is the exact bucket that answers "my deleted space is still in the table".
      expect(body.localOnly).toEqual([
        { id: "db-3", confluenceSpaceId: "sp-localonly", key: "GONE", name: "Vladislav Ozinkovsky" },
      ]);
      // renamed: same id, different key/name — would be UPDATED on next refresh.
      expect(body.renamed).toEqual([
        {
          confluenceSpaceId: "sp-renamed",
          local: { key: "OLD", name: "Old Name" },
          upstream: { key: "PLATFORM", name: "Platform Eng" },
        },
      ]);
      // upstream/local: complete listings (smoke-check shape).
      expect(body.upstream).toHaveLength(3);
      expect(body.local).toHaveLength(3);

      await app.close();
    });

    it("surfaces Atlassian errors as 502 instead of failing opaquely", async () => {
      setupOrg();
      const { encrypt } = await import("@antatlas/shared");
      mockPrisma.confluenceConnection.findUnique.mockResolvedValue({
        cloudId: "cloud-x",
        accessToken: encrypt("real-token", "a".repeat(64)),
        tokenExpiresAt: new Date(Date.now() + 60 * 60_000),
      });
      mockPrisma.confluenceSpace.findMany.mockResolvedValue([]);
      withFetchMock(() => ({ ok: false, status: 503, body: {} }));

      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/confluence/spaces/diagnostic",
      });
      restoreFetch();

      expect(res.statusCode).toBe(502);
      expect(JSON.parse(res.body).error).toBe("ATLASSIAN_LIST_SPACES_FAILED");
      await app.close();
    });
  });

  it("multi-org: returns connected:false (not a fallback to another org) when active Clerk org has no local mapping", async () => {
    // A user just switched to a Clerk org we have no local Organization for.
    // The previous "first org owned by user" fallback would silently leak
    // org A's payload here. Correct behaviour: connected:false.
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    mockPrisma.organization.findUnique.mockResolvedValue(null);
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({
      getUserId: () => MOCK_USER_ID,
      getClerkOrgId: () => "clerk_org_unmapped",
    });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).connected).toBe(false);
    // Must NOT fall through to the wrong org.
    expect(mockPrisma.organization.findMany).not.toHaveBeenCalled();
    await app.close();
  });
});

// ─── Callback ────────────────────────────────────────────────────────────────

describe("GET /api/v1/confluence/callback", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("returns 400 when code is missing", async () => {
    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/callback?state=abc" });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("returns 400 when state is missing", async () => {
    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/callback?code=abc" });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("returns 400 when state is invalid/expired", async () => {
    redisMock.get.mockResolvedValue(null); // state not found in Redis

    const app = await buildTestServer();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/confluence/callback?code=auth-code&state=expired-state",
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("redirects to error URL when user denies OAuth", async () => {
    const app = await buildTestServer();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/confluence/callback?error=access_denied",
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("confluence_error=access_denied");
    await app.close();
  });

  it("exchanges code, stores connection, queues ingestion, redirects on success", async () => {
    // A4 post-review — state is JSON-encoded.
    redisMock.get.mockResolvedValue(
      JSON.stringify({ userId: MOCK_USER_ID, orgId: "org-1" }),
    );
    vi.mocked(exchangeCodeForTokens).mockResolvedValue({
      access_token: "access-abc",
      refresh_token: "refresh-xyz",
      expires_in: 3600,
      scope: "read:space:confluence read:page:confluence",
    });
    vi.mocked(getCloudId).mockResolvedValue({
      id: "cloud-abc",
      url: "https://acme.atlassian.net",
      name: "Acme",
    });
    // Fresh connect (no existing row) → onboarding redirect uses confluence_connected=true
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);
    mockPrisma.confluenceConnection.upsert.mockResolvedValue(MOCK_CONNECTION);

    const app = await buildTestServer();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/confluence/callback?code=auth-code&state=valid-state",
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("confluence_connected=true");
    expect(mockPrisma.confluenceConnection.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1" },
        create: expect.objectContaining({
          cloudId: "cloud-abc",
          siteUrl: "https://acme.atlassian.net",
          // A4 post-review — initiator captured in both fields on create.
          originallyConnectedByClerkUserId: MOCK_USER_ID,
          lastRefreshedByClerkUserId: MOCK_USER_ID,
          lastTokenRefreshAt: expect.any(Date),
        }),
      }),
    );
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "ingest-confluence",
      expect.objectContaining({ orgId: "org-1" }),
    );
    await app.close();
  });

  it("redirects to error URL when token exchange fails", async () => {
    redisMock.get.mockResolvedValue("org-1");
    vi.mocked(exchangeCodeForTokens).mockRejectedValue(new Error("token exchange failed"));

    const app = await buildTestServer();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/confluence/callback?code=bad-code&state=valid-state",
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("confluence_error=callback_failed");
    await app.close();
  });
});

// ─── P2.2 Webhook receiver ───────────────────────────────────────────────

describe("POST /api/v1/webhooks/confluence", () => {
  const SECRET = "test-confluence-webhook-secret"; // matches setup.ts
  const ORG_ID = "org-1";

  function sign(body: string): string {
    // Re-derive — keeps the test contract honest if the route ever changes
    // header name or hash algorithm, the test will catch it.
    const { createHmac } = require("node:crypto");
    return "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "cf-conn-1" });
  });

  it("returns 401 on missing signature", async () => {
    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ event: "page_updated", page: { id: "1" } }),
    });
    expect(res.statusCode).toBe(401);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 401 on bad signature", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "page_updated", page: { id: "1" } });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": "sha256=deadbeef" },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 400 when orgId is missing", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "page_updated", page: { id: "1" } });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("orgId");
    await app.close();
  });

  it("returns 200 and drops events for orgs without a Confluence connection", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "page_updated", page: { id: "1" } });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ received: true, dropped: "no_connection" });
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("drops unknown event types without enqueuing a job", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "comment_created", page: { id: "1" } });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ received: true, dropped: "unknown_event" });
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 400 when page.id is missing", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "page_updated", page: {} });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("enqueues a trimmed PROCESS_CONFLUENCE_PAGE_EVENT job for a valid page_updated event", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({
      event: "page_updated",
      timestamp: 1735689600000,
      page: { id: "12345", spaceKey: "ENG" },
      userAccountId: "5b10ac...",  // intentionally noise — must NOT reach the worker payload
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ received: true });
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "process-confluence-page-event",
      {
        orgId: ORG_ID,
        confluencePageId: "12345",
        eventType: "page_updated",
        occurredAt: 1735689600000,
        // ATL-046 — every payload now carries parentRequestId (null in tests
        // that don't go through the observability plugin's onRequest hook).
        parentRequestId: null,
      },
      // ATL-015 — opts.jobId is now passed via deriveJobId for the dedup story.
      expect.objectContaining({ jobId: expect.stringContaining("confluencePage_") }),
    );
    await app.close();
  });

  it("normalizes a numeric page.id to a string and defaults occurredAt when missing", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "page_created", page: { id: 67890 } });
    const before = Date.now();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    const enqueued = mockQueueAdd.mock.calls[0]![1] as {
      orgId: string;
      confluencePageId: string;
      eventType: string;
      occurredAt: number;
    };
    expect(enqueued.confluencePageId).toBe("67890");
    expect(enqueued.eventType).toBe("page_created");
    expect(enqueued.occurredAt).toBeGreaterThanOrEqual(before);
    await app.close();
  });

  it("accepts removal events (page_removed, page_archived, page_trashed) and forwards them", async () => {
    const app = await buildTestServer();
    for (const eventType of ["page_removed", "page_archived", "page_trashed"]) {
      mockQueueAdd.mockClear();
      const body = JSON.stringify({ event: eventType, page: { id: "1" }, timestamp: 1 });
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
        headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
        payload: body,
      });
      expect(res.statusCode).toBe(200);
      expect(mockQueueAdd).toHaveBeenCalledWith(
        "process-confluence-page-event",
        expect.objectContaining({ eventType }),
        expect.objectContaining({ jobId: expect.stringContaining("confluencePage_") }),
      );
    }
    await app.close();
  });
});
