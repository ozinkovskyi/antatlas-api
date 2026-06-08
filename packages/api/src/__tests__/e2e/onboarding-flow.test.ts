import { vi, describe, it, expect, beforeEach } from "vitest";
import { JOBS } from "@antatlas/shared";

// ATL-044 — Chained user-journey E2E test, closing the final DoD item
// from ATL-007 (OAuth callbacks). Each step in the freshness onboarding
// has unit coverage in `routes/github.routes.test.ts` and
// `routes/confluence.routes.test.ts`; this file asserts the steps
// compose correctly so a regression in any single step is caught BEFORE
// a hand-tested manual smoke test catches it post-merge.
//
// API-level integration (not Playwright). A full browser flow would
// require live OAuth credentials + dev DB; the high-leverage regression
// class — "step N still works in isolation but the chain is broken" —
// is caught here.

// ─── Hoisted mocks ────────────────────────────────────────────────────

const mockPrisma = vi.hoisted(() => {
  const prisma: Record<string, unknown> = {
    organization: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    organizationMember: { create: vi.fn() },
    organizationSettings: { findUnique: vi.fn(), create: vi.fn() },
    gitHubConnection: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    confluenceConnection: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    syncJob: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ id: "sj-1" }),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    // Required stubs for routes registered on the shared testServer.
    repository: { findMany: vi.fn(), findFirst: vi.fn() },
    freshnessScore: {
      groupBy: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      findFirst: vi.fn(),
    },
    confluencePage: { findMany: vi.fn() },
    confluenceSpace: { findMany: vi.fn() },
    file: { findMany: vi.fn() },
    serviceNode: { findMany: vi.fn(), findFirst: vi.fn() },
    serviceEdge: { findMany: vi.fn() },
    trailEvent: { findMany: vi.fn(), findFirst: vi.fn() },
    slackConnection: { upsert: vi.fn(), findFirst: vi.fn() },
    champion: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
    // Audit + sourceFetch tables — touched by recordAuditEvent on org
    // create. We don't assert on them; they just need to exist as
    // jest-style mocks so the calls don't throw.
    orgAuditEvent: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
    sourceFetchAudit: { create: vi.fn() },
  };
  // $transaction in the real client takes a callback and passes a tx
  // proxy of the same shape. Tests want the same mocks to fire whether
  // they were called inside or outside a transaction, so we hand the
  // root prisma object back as the tx.
  prisma.$transaction = vi
    .fn()
    .mockImplementation(async (cb: (tx: typeof prisma) => Promise<unknown>) =>
      cb(prisma),
    );
  return prisma;
});

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "job-1" }));
const mockGetJobCounts = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ active: 0, waiting: 0 }),
);
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({
    add: mockQueueAdd,
    close: vi.fn(),
    getJobCounts: mockGetJobCounts,
  })),
}));

// Redis backs Confluence OAuth state — `setex` on auth-url, `get` + `del`
// on callback. Tests drive the round-trip explicitly.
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

// External-HTTP service shims — GitHub installation lookup + Atlassian
// token exchange. These are the only external calls in the chain;
// everything else is in-process.
const mockGetInstallation = vi.hoisted(() => vi.fn());
vi.mock("../../services/github.service.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../services/github.service.js")>();
  return { ...real, getInstallation: mockGetInstallation };
});

const mockExchangeCodeForTokens = vi.hoisted(() => vi.fn());
const mockGetCloudId = vi.hoisted(() => vi.fn());
vi.mock("../../services/confluence.service.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../services/confluence.service.js")>();
  return {
    ...real,
    exchangeCodeForTokens: mockExchangeCodeForTokens,
    getCloudId: mockGetCloudId,
  };
});

import { buildTestServer } from "../helpers/testServer.js";

// ─── Fixtures ─────────────────────────────────────────────────────────

const USER_ID = "user_e2e_test";
const ORG_ID = "org-e2e-1";
const INSTALLATION_ID = 9876543;
const CLOUD_ID = "cloud-e2e-abc";

const NEW_ORG_ROW = {
  id: ORG_ID,
  name: "E2E Test Co",
  clerkOrgId: null,
  createdByClerkUserId: USER_ID,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const ORG_WITH_MEMBER = {
  ...NEW_ORG_ROW,
  members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: USER_ID }],
  settings: null,
};

// ─── The journey ──────────────────────────────────────────────────────

describe("E2E — fresh user OAuth onboarding flow (ATL-044, closes ATL-007 DoD #4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Restore the default-resolve values that vi.clearAllMocks wipes.
    mockQueueAdd.mockResolvedValue({ id: "job-1" });
    redisMock.setex.mockResolvedValue("OK");
    redisMock.del.mockResolvedValue(1);
    mockPrisma.syncJob.findFirst.mockResolvedValue(null);
    mockPrisma.syncJob.create.mockResolvedValue({ id: "sj-1" });
    mockPrisma.syncJob.findMany.mockResolvedValue([]);
  });

  it("creates org → installs GitHub App → connects Confluence → enqueues first ingest", async () => {
    const app = await buildTestServer({ getUserId: () => USER_ID });

    // ── Step 1: Create org ──────────────────────────────────────────
    // Fresh user: no org yet, so the orgs.create path runs (not the
    // early-return 200 short-circuit).
    mockPrisma.organization.findFirst.mockResolvedValueOnce(null);
    mockPrisma.organization.create.mockResolvedValueOnce(NEW_ORG_ROW);

    const orgRes = await app.inject({
      method: "POST",
      url: "/api/v1/orgs",
      payload: { name: "E2E Test Co" },
    });
    expect(orgRes.statusCode).toBeLessThan(300);
    expect(mockPrisma.organization.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.organization.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: "E2E Test Co",
          createdByClerkUserId: USER_ID,
        }),
      }),
    );

    // Subsequent steps go through `orgContext`, which reads via
    // `findMany` + member relationship. Stub the org-with-member shape
    // so the middleware resolves cleanly.
    mockPrisma.organization.findMany.mockResolvedValue([ORG_WITH_MEMBER]);
    mockPrisma.organization.findFirst.mockResolvedValue(NEW_ORG_ROW);

    // ── Step 2: Issue GitHub install URL ────────────────────────────
    // Authenticated, no orgContext on this route — only Clerk session.
    const installUrlRes = await app.inject({
      method: "GET",
      url: "/api/v1/github/install-url",
    });
    expect(installUrlRes.statusCode).toBe(200);
    const installUrlBody = JSON.parse(installUrlRes.body) as { url: string };
    // GitHub install URLs follow `https://github.com/apps/<slug>/installations/new`
    // — we don't assert the exact slug (test config) but the prefix proves
    // the route used the configured app rather than a placeholder.
    expect(installUrlBody.url).toMatch(/^https:\/\/github\.com\/apps\//);

    // ── Step 3: GitHub installation callback ────────────────────────
    // GitHub redirected the browser back; backend records the install.
    mockGetInstallation.mockResolvedValueOnce({
      accountLogin: "e2e-test-org",
      accountType: "Organization",
    });
    mockPrisma.gitHubConnection.upsert.mockResolvedValueOnce({
      id: "gh-conn-1",
      orgId: ORG_ID,
      installationId: BigInt(INSTALLATION_ID),
      accountLogin: "e2e-test-org",
      accountType: "Organization",
      permissions: {},
    });

    const ghCallbackRes = await app.inject({
      method: "POST",
      url: "/api/v1/github/callback",
      payload: {
        installationId: INSTALLATION_ID,
        accountLogin: "fallback-ignored",
        accountType: "fallback-ignored",
        permissions: {},
      },
    });
    expect(ghCallbackRes.statusCode).toBeLessThan(300);

    // A4 attribution split: BOTH `originallyConnectedByClerkUserId`
    // (create only, never overwritten) AND `lastRefreshedByClerkUserId`
    // (every callback) must be set to the fresh user on first connect.
    expect(mockPrisma.gitHubConnection.upsert).toHaveBeenCalledTimes(1);
    const ghUpsertCall = mockPrisma.gitHubConnection.upsert.mock.calls[0]![0] as {
      create: Record<string, unknown>;
    };
    expect(ghUpsertCall.create).toMatchObject({
      orgId: ORG_ID,
      originallyConnectedByClerkUserId: USER_ID,
      lastRefreshedByClerkUserId: USER_ID,
    });
    // installationId arrives as BigInt — proves the route honored the
    // schema (Number > 2^53 would silently corrupt without BigInt).
    expect(typeof ghUpsertCall.create.installationId).toBe("bigint");

    // ── Step 4: Issue Confluence auth URL ───────────────────────────
    // The route serializes `{userId, orgId}` JSON into Redis under the
    // OAuth state key. We capture the state value so the callback
    // step can replay it.
    let capturedState: string | undefined;
    redisMock.setex.mockImplementationOnce(
      async (_key: string, _ttl: number, _value: string) => {
        // `_key` shape is `confluence_state:<token>`; the test only
        // needs the random token portion so the callback can fetch it.
        capturedState = String(_key).replace("confluence_state:", "");
        return "OK";
      },
    );

    const cfAuthRes = await app.inject({
      method: "GET",
      url: "/api/v1/confluence/auth-url",
    });
    expect(cfAuthRes.statusCode).toBe(200);
    const cfAuthBody = JSON.parse(cfAuthRes.body) as { url: string };
    expect(cfAuthBody.url).toContain("auth.atlassian.com/authorize");
    expect(redisMock.setex).toHaveBeenCalled();
    expect(capturedState).toBeDefined();

    // ── Step 5: Confluence OAuth callback ───────────────────────────
    // Atlassian redirected back with the code + state we issued.
    redisMock.get.mockResolvedValueOnce(
      JSON.stringify({ userId: USER_ID, orgId: ORG_ID }),
    );
    mockExchangeCodeForTokens.mockResolvedValueOnce({
      access_token: "atl-access-plain",
      refresh_token: "atl-refresh-plain",
      expires_in: 3600,
      scope: "read:confluence-content.all offline_access",
      token_type: "Bearer",
    });
    mockGetCloudId.mockResolvedValueOnce({
      id: CLOUD_ID,
      url: "https://e2e-test.atlassian.net",
      name: "E2E Test",
      scopes: [],
    });
    mockPrisma.confluenceConnection.findUnique.mockResolvedValueOnce(null);
    mockPrisma.confluenceConnection.upsert.mockResolvedValueOnce({
      id: "cf-conn-1",
      orgId: ORG_ID,
      cloudId: CLOUD_ID,
      siteUrl: "https://e2e-test.atlassian.net",
    });

    const cfCallbackRes = await app.inject({
      method: "GET",
      url: `/api/v1/confluence/callback?code=atl-auth-code&state=${capturedState}`,
    });
    expect(cfCallbackRes.statusCode).toBeGreaterThanOrEqual(300);
    expect(cfCallbackRes.statusCode).toBeLessThan(400);

    expect(mockPrisma.confluenceConnection.upsert).toHaveBeenCalledTimes(1);
    const cfUpsertCall = mockPrisma.confluenceConnection.upsert.mock.calls[0]![0] as {
      create: Record<string, unknown>;
    };
    // Encryption-at-rest assertion. The plaintext tokens MUST NOT land
    // on the row; the encrypted ciphertext must differ from plaintext.
    expect(cfUpsertCall.create.accessToken).toBeDefined();
    expect(cfUpsertCall.create.refreshToken).toBeDefined();
    expect(cfUpsertCall.create.accessToken).not.toBe("atl-access-plain");
    expect(cfUpsertCall.create.refreshToken).not.toBe("atl-refresh-plain");
    // A4 attribution mirrored on the Confluence side.
    expect(cfUpsertCall.create).toMatchObject({
      orgId: ORG_ID,
      cloudId: CLOUD_ID,
      originallyConnectedByClerkUserId: USER_ID,
      lastRefreshedByClerkUserId: USER_ID,
    });

    // ── Step 6: Trigger first ingest ────────────────────────────────
    // POST /freshness/refresh fans out:
    //   - confluenceQueue.add(INGEST_CONFLUENCE, { orgId })
    //   - githubQueue.add(INGEST_REPOS, { ... })
    //   - freshnessQueue.add(COMPUTE_FRESHNESS, ...) — delayed
    // ATL-056 — the atomic claim moved into RefreshLifecycle.start(),
    // which calls prisma.organization.findUnique + creates a sync_jobs row.
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({
      id: "cf-conn-1",
    });
    mockPrisma.confluenceConnection.update.mockResolvedValue({});
    (mockPrisma.organization.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: ORG_ID,
    });
    mockPrisma.syncJob.create.mockResolvedValue({
      id: "sj-e2e",
      orgId: ORG_ID,
      scope: "org",
      status: "active",
      progress: 0,
      stage: "ingesting",
    });
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue({
      installationId: BigInt(INSTALLATION_ID),
    });

    const refreshRes = await app.inject({
      method: "POST",
      url: "/api/v1/freshness/refresh",
      payload: {},
    });
    expect(refreshRes.statusCode).toBeLessThan(300);

    // The refresh route enqueues both INGEST_CONFLUENCE and INGEST_REPOS
    // when both connections are present. We don't care about call
    // ordering — only that both fired.
    const enqueuedJobNames = mockQueueAdd.mock.calls.map(
      (call) => call[0] as string,
    );
    expect(enqueuedJobNames).toContain(JOBS.INGEST_CONFLUENCE);
    expect(enqueuedJobNames).toContain(JOBS.INGEST_REPOS);

    await app.close();
  });
});
