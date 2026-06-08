import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn() },
  docUpdateProposal: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  confluenceConnection: {
    findUnique: vi.fn(),
  },
  organizationSettings: {
    findUnique: vi.fn(),
  },
  sourceFetchAudit: {
    create: vi.fn(),
  },
  // A1 — diagnostics endpoint reads DrafterRunLog rows to compute
  // cacheHitRate; the model needs to be present on the mocked client
  // even though only findMany is exercised.
  drafterRunLog: {
    findMany: vi.fn(),
  },
  // S2.6 — list endpoint always reads the requesting user's
  // championships so it can stamp `isYours` on each row.
  champion: {
    findMany: vi.fn(),
  },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

// F2 — llmQueue.add is exercised by the Approve route when the env flag
// is on. We mock the queue.service module so the test can assert + drive
// enqueue behavior without booting BullMQ.
const queueMocks = vi.hoisted(() => ({
  llmQueueAdd: vi.fn(),
}));

vi.mock("../../services/queue.service.js", () => ({
  llmQueue: { add: queueMocks.llmQueueAdd, close: vi.fn() },
  confluenceQueue: { add: vi.fn(), close: vi.fn() },
  webhookQueue: { add: vi.fn(), close: vi.fn() },
  githubQueue: { add: vi.fn(), close: vi.fn() },
  freshnessQueue: { add: vi.fn(), close: vi.fn() },
}));

// F2 — config is mocked so tests can toggle ENABLE_CONFLUENCE_DRAFT_WRITEBACK
// per-suite. Mutate the hoisted object directly; the mock factory returns
// the same reference each time so changes take effect immediately.
const configMock = vi.hoisted(() => ({
  config: {
    ENABLE_CONFLUENCE_DRAFT_WRITEBACK: false,
    ENCRYPTION_KEY: "x".repeat(64),
    FRONTEND_URL: "http://localhost:5173",
    CONFLUENCE_WEBHOOK_SECRET: "test",
    REDIS_HOST: "localhost",
    REDIS_PORT: 6379,
  },
}));
vi.mock("../../config.js", () => configMock);

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

const redisMock = vi.hoisted(() => ({ set: vi.fn(), get: vi.fn(), del: vi.fn(), quit: vi.fn() }));
vi.mock("ioredis", () => ({
  default: vi.fn(() => redisMock),
  Redis: vi.fn(() => redisMock),
}));

// C1 — mock the shared integration helpers so the route can exercise its
// happy + error branches without firing real HTTP. We keep
// `withEphemeralFetch` semantically faithful (calls fetcher, calls
// processor, propagates errors) so the route's try/catch branches stay
// honest in the test. The spy on `withEphemeralFetch` lets us assert the
// audit-write contract at the route layer: the route MUST call into the
// audited wrapper (not call getPageContent directly), and the ctx passed
// must include the sentinel jobName so audit rows stay attributable.
const sharedMocks = vi.hoisted(() => ({
  getValidToken: vi.fn(),
  getPageContent: vi.fn(),
  withEphemeralFetch: vi.fn(),
}));

vi.mock("@antatlas/shared", async (importOriginal) => {
  const real = await importOriginal<typeof import("@antatlas/shared")>();
  // Default impl is passthrough (call fetcher, call processor). Individual
  // tests can clobber sharedMocks.withEphemeralFetch.mockImplementation
  // for finer assertions on the ctx shape.
  sharedMocks.withEphemeralFetch.mockImplementation(async (_ctx, fetcher, processor) => {
    const content = await fetcher();
    return processor(content);
  });
  return {
    ...real,
    getValidToken: sharedMocks.getValidToken,
    getPageContent: sharedMocks.getPageContent,
    withEphemeralFetch: sharedMocks.withEphemeralFetch,
  };
});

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

const baseProposal = {
  id: "proposal-1",
  orgId: "org-1",
  matchId: "match-1",
  docSourceId: "ds-1",
  triggeringState: "drifting" as const,
  status: "open" as const,
  changeSummary: "API renamed",
  relatedEventIds: [],
  dismissedReason: null,
  // F3 (A1) — new draft metadata columns. Defaults match the migration.
  draftBody: null as string | null,
  draftBodyHash: null as string | null,
  draftedAt: null as Date | null,
  draftSignalIds: [] as string[],
  draftEventIds: [] as string[],
  draftModel: null as string | null,
  draftError: null as string | null,
  applyingAt: null as Date | null,
  appliedAt: null as Date | null,
  // B12 — optimistic-lock token. Default 0 (schema default).
  version: 0 as number,
  confluenceDraftLink: null as string | null,
  applyError: null as string | null,
  createdAt: new Date(),
  updatedAt: new Date(),
  docSource: {
    id: "ds-1",
    title: "Some doc",
    url: null,
    provider: "confluence" as const,
    externalId: "page-1",
  },
  match: {
    id: "match-1",
    status: "auto_linked",
    repoId: "repo-1",
    specId: null,
    serviceId: null,
    score: 87,
    // S2.6 — list-route include adds `service: { name }`; default to null
    // (match has no linked service node).
    service: null as { name: string } | null,
  },
};

describe("GET /api/v1/proposals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    // S2.6 — default the requesting user to NOT a Champion of anything;
    // assignedTo=me + isYours tests below override per-case.
    mockPrisma.champion.findMany.mockResolvedValue([]);
    // vi.clearAllMocks wipes mock implementations — re-install the
    // passthrough so the route's withEphemeralFetch call still works.
    sharedMocks.withEphemeralFetch.mockImplementation(async (_ctx, fetcher, processor) => {
      const content = await fetcher();
      return processor(content);
    });
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("lists open proposals for the org by default", async () => {
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([baseProposal]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.proposals).toHaveLength(1);
    expect(body.proposals[0].id).toBe("proposal-1");
    expect(mockPrisma.docUpdateProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ orgId: "org-1", status: "open" }),
      }),
    );
    await app.close();
  });

  it("filters by matchId when provided", async () => {
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/proposals?matchId=match-99" });
    expect(mockPrisma.docUpdateProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ matchId: "match-99" }),
      }),
    );
    await app.close();
  });

  it("filters by status when provided", async () => {
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/proposals?status=dismissed" });
    expect(mockPrisma.docUpdateProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "dismissed" }),
      }),
    );
    await app.close();
  });

  it("omits draftBody from the list response (payload size)", async () => {
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([baseProposal]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/proposals" });
    expect(mockPrisma.docUpdateProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        omit: { draftBody: true },
      }),
    );
    await app.close();
  });

  it("accepts the new applying / superseded status filters added by F3", async () => {
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/proposals?status=applying" });
    expect(mockPrisma.docUpdateProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "applying" }),
      }),
    );
    await app.close();
  });

  // S2.6 — `isYours` is stamped on every row based on whether the
  // requesting user Champions the matched service.
  it("stamps isYours=true on rows whose matched service the user Champions", async () => {
    mockPrisma.champion.findMany.mockResolvedValue([{ serviceName: "billing" }]);
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([
      { ...baseProposal, id: "p-yours", match: { ...baseProposal.match, service: { name: "billing" } } },
      { ...baseProposal, id: "p-not-yours", match: { ...baseProposal.match, service: { name: "auth" } } },
      { ...baseProposal, id: "p-no-service", match: { ...baseProposal.match, service: null } },
    ]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { proposals: { id: string; isYours: boolean }[] };
    const byId = Object.fromEntries(body.proposals.map((p) => [p.id, p.isYours]));
    expect(byId["p-yours"]).toBe(true);
    expect(byId["p-not-yours"]).toBe(false);
    expect(byId["p-no-service"]).toBe(false);
    await app.close();
  });

  it("isYours=false on every row when the user Champions nothing", async () => {
    mockPrisma.champion.findMany.mockResolvedValue([]);
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([
      { ...baseProposal, match: { ...baseProposal.match, service: { name: "billing" } } },
    ]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals" });
    const body = res.json() as { proposals: { isYours: boolean }[] };
    expect(body.proposals[0]!.isYours).toBe(false);
    await app.close();
  });

  it("on assignedTo=me reuses the same championship set (no second findMany call) and stamps isYours=true on every returned row", async () => {
    mockPrisma.champion.findMany.mockResolvedValue([{ serviceName: "billing" }]);
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([
      { ...baseProposal, match: { ...baseProposal.match, service: { name: "billing" } } },
    ]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals?assignedTo=me" });
    const body = res.json() as { proposals: { isYours: boolean }[] };
    expect(body.proposals).toHaveLength(1);
    expect(body.proposals[0]!.isYours).toBe(true);
    // One championship lookup per request — either reused from the
    // filter step (Viewer path) or the standalone isYours lookup
    // (Owner/Approver path, post-2026-05-27).
    expect(mockPrisma.champion.findMany).toHaveBeenCalledTimes(1);
    await app.close();
  });

  // S2.1-extension (2026-05-27) — Owner + Approver get the org-wide open
  // list on `?assignedTo=me` even with zero Championships. The empty My
  // queue was a pilot blocker: an org without Champions had no work
  // surfaced to its acting roles. Viewer keeps the Champion-only
  // semantic; without a championship the response stays empty by design
  // (Viewer can't act on rows anyway, so a populated queue would be
  // misleading).
  describe("S2.1-extension — assignedTo=me by role", () => {
    function withRole(role: "Owner" | "Approver" | "Viewer") {
      mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
      mockPrisma.organization.findMany.mockResolvedValue([
        { ...MOCK_ORG, members: [{ role, joinedAt: new Date(), clerkUserId: "test" }] },
      ]);
    }

    it("Owner with 0 Championships still gets the org-wide open list", async () => {
      withRole("Owner");
      mockPrisma.champion.findMany.mockResolvedValue([]);
      mockPrisma.docUpdateProposal.findMany.mockResolvedValue([baseProposal]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/proposals?assignedTo=me" });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { proposals: { id: string; isYours: boolean }[] };
      expect(body.proposals).toHaveLength(1);
      // No Championship → no row carries the badge, but the row is still listed.
      expect(body.proposals[0]!.isYours).toBe(false);
      // Crucially: the prisma WHERE must NOT include a service-name filter
      // for Owner — verify the query is org-wide.
      expect(mockPrisma.docUpdateProposal.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.not.objectContaining({
            match: expect.anything(),
          }),
        }),
      );
      await app.close();
    });

    it("Approver with 0 Championships also gets the org-wide open list", async () => {
      withRole("Approver");
      mockPrisma.champion.findMany.mockResolvedValue([]);
      mockPrisma.docUpdateProposal.findMany.mockResolvedValue([baseProposal]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/proposals?assignedTo=me" });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { proposals: unknown[] };
      expect(body.proposals).toHaveLength(1);
      await app.close();
    });

    it("Viewer with 0 Championships still short-circuits to empty (read-only role, nothing to act on)", async () => {
      withRole("Viewer");
      mockPrisma.champion.findMany.mockResolvedValue([]);
      // Even if findMany would return rows, the short-circuit fires first.
      mockPrisma.docUpdateProposal.findMany.mockResolvedValue([baseProposal]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/proposals?assignedTo=me" });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { proposals: unknown[] };
      expect(body.proposals).toHaveLength(0);
      // Sanity: we never reached the proposals findMany because the
      // short-circuit returned before it.
      expect(mockPrisma.docUpdateProposal.findMany).not.toHaveBeenCalled();
      await app.close();
    });

    it("Viewer who IS a Champion still gets their Champion-filtered list (regression: don't blanket-block Viewer)", async () => {
      withRole("Viewer");
      mockPrisma.champion.findMany.mockResolvedValue([{ serviceName: "billing" }]);
      mockPrisma.docUpdateProposal.findMany.mockResolvedValue([
        { ...baseProposal, match: { ...baseProposal.match, service: { name: "billing" } } },
      ]);
      const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/proposals?assignedTo=me" });
      const body = res.json() as { proposals: { isYours: boolean }[] };
      expect(body.proposals).toHaveLength(1);
      expect(body.proposals[0]!.isYours).toBe(true);
      await app.close();
    });
  });
});

describe("GET /api/v1/proposals/:id (C1 detail)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    // vi.clearAllMocks wipes mock implementations — re-install the
    // passthrough so the route's withEphemeralFetch call still works.
    sharedMocks.withEphemeralFetch.mockImplementation(async (_ctx, fetcher, processor) => {
      const content = await fetcher();
      return processor(content);
    });
  });

  it("returns 404 when not found", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals/missing" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  // C1 trust verify: cross-org returns 404 (not 403) — matches the codebase
  // convention so we don't disclose existence of resources in other orgs.
  it("returns 404 when proposal belongs to another org (no existence disclosure)", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue({
      ...baseProposal,
      orgId: "other-org",
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals/proposal-1" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("returns the proposal + draftBody + currentBody on the happy path", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue({
      ...baseProposal,
      draftBody: "<p>drafted body</p>",
    });
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "conn-1" });
    sharedMocks.getValidToken.mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    sharedMocks.getPageContent.mockResolvedValue("<p>current body</p>");

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals/proposal-1" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.proposal.id).toBe("proposal-1");
    expect(body.draftBody).toBe("<p>drafted body</p>");
    expect(body.currentBody).toBe("<p>current body</p>");
    expect(body.currentBodyError).toBeNull();
    expect(sharedMocks.getPageContent).toHaveBeenCalledWith("cloud-1", "page-1", "tok");
    await app.close();
  });

  it("returns currentBody=null + sentinel error when docSource provider is not confluence", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue({
      ...baseProposal,
      docSource: { ...baseProposal.docSource, provider: "markdown" },
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals/proposal-1" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.currentBody).toBeNull();
    expect(body.currentBodyError).toBe("provider-unsupported-for-current-body-fetch");
    // No connection lookup, no upstream call.
    expect(mockPrisma.confluenceConnection.findUnique).not.toHaveBeenCalled();
    expect(sharedMocks.getPageContent).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns currentBody=null + 'confluence-not-connected' when the org has no connection row", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals/proposal-1" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.currentBody).toBeNull();
    expect(body.currentBodyError).toBe("confluence-not-connected");
    expect(sharedMocks.getPageContent).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns currentBody=null + sentinel error when getPageContent throws — does NOT echo upstream message", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "conn-1" });
    sharedMocks.getValidToken.mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    // Intentionally leak-shaped error: if the route echoed `err.message`, the
    // response would carry the leaked secret. Asserting equality (NOT
    // toContain) catches any future regression that re-introduces echoing.
    sharedMocks.getPageContent.mockRejectedValue(
      new Error("Failed to refresh Confluence token: 401 {\"secret\":\"abc123\"}"),
    );

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals/proposal-1" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.currentBody).toBeNull();
    // Sentinel string only — no upstream content reflected.
    expect(body.currentBodyError).toBe("current-body-fetch-failed");
    expect(body.currentBodyError).not.toContain("secret");
    expect(body.currentBodyError).not.toContain("401");
    await app.close();
  });

  it("draftBody is null when the drafter hasn't run yet (proposal exists, draft pending)", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal); // draftBody=null
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "conn-1" });
    sharedMocks.getValidToken.mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    sharedMocks.getPageContent.mockResolvedValue("<p>still here</p>");

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals/proposal-1" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.draftBody).toBeNull();
    expect(body.currentBody).toBe("<p>still here</p>");
    await app.close();
  });

  it("includes docSource.provider + externalId in the prisma include (so the route can route the fetch)", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "conn-1" });
    sharedMocks.getValidToken.mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    sharedMocks.getPageContent.mockResolvedValue("<p>body</p>");

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/proposals/proposal-1" });

    expect(mockPrisma.docUpdateProposal.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          docSource: expect.objectContaining({
            select: expect.objectContaining({ provider: true, externalId: true }),
          }),
        }),
      }),
    );
    await app.close();
  });

  // C1 trust verify (route-layer): the body fetch MUST go through
  // withEphemeralFetch, and the ctx must carry the sentinel jobName so
  // audit rows stay attributable when sourceFetchAudit is grouped by
  // (orgId, jobName). A future regression that imports getPageContent
  // directly into the route would silently break the audit trail; this
  // test pins the wiring.
  it("wraps the currentBody fetch in withEphemeralFetch with the API sentinel ctx", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "conn-1" });
    sharedMocks.getValidToken.mockResolvedValue({
      token: "tok",
      cloudId: "cloud-1",
      siteUrl: "https://acme.atlassian.net",
    });
    sharedMocks.getPageContent.mockResolvedValue("<p>body</p>");

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/proposals/proposal-1" });

    // B1 — the detail route fires TWO `withEphemeralFetch` calls in
    // parallel for open proposals: one for `currentBody`, one for
    // `targetMeta` (the live target-state probe). Both contribute
    // audit rows. Assert on the FIRST call's ctx (the body fetch),
    // which uses the original `api-proposal-detail` sentinel.
    expect(sharedMocks.withEphemeralFetch).toHaveBeenCalledTimes(2);
    const [ctx] = sharedMocks.withEphemeralFetch.mock.calls[0]!;
    expect(ctx).toEqual({
      orgId: "org-1",
      jobId: "api-proposal-detail",
      jobName: "api-proposal-detail",
      provider: "confluence",
      resource: "page-1",
    });
    // B1 — the second call (targetMeta) uses a distinct sentinel so
    // operators tracking SourceFetchAudit can tell the two fetches apart.
    const [metaCtx] = sharedMocks.withEphemeralFetch.mock.calls[1]!;
    expect(metaCtx.jobName).toBe("api-proposal-detail-target-meta");
    await app.close();
  });

  it("does NOT call withEphemeralFetch when proposal docSource provider isn't confluence", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue({
      ...baseProposal,
      docSource: { ...baseProposal.docSource, provider: "markdown" },
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/proposals/proposal-1" });
    expect(sharedMocks.withEphemeralFetch).not.toHaveBeenCalled();
    await app.close();
  });

  it("does NOT call withEphemeralFetch when Confluence is not connected for the org", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/proposals/proposal-1" });
    expect(sharedMocks.withEphemeralFetch).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("POST /api/v1/proposals/:id/approve (C2 F3a-only)", () => {
  // baseProposal has draftBody=null; the happy-path tests below supply a
  // drafted variant via spread. The match.status is "auto_linked" which is
  // freshness-eligible per FRESHNESS_ELIGIBLE_STATUSES.
  const draftedProposal = {
    ...baseProposal,
    draftBody: "<p>drafted body</p>",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    // vi.clearAllMocks wipes mock implementations — re-install the
    // passthrough so the route's withEphemeralFetch call still works.
    sharedMocks.withEphemeralFetch.mockImplementation(async (_ctx, fetcher, processor) => {
      const content = await fetcher();
      return processor(content);
    });
    // ADR-004 — the F3a describe asserts writebackEnabled=false. The
    // resolver now reads process.env, so the host env (which may have
    // ENABLE_CONFLUENCE_DRAFT_WRITEBACK=true) needs to be masked.
    vi.stubEnv("ENABLE_CONFLUENCE_DRAFT_WRITEBACK", "false");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns 404 when the proposal does not exist", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/missing/approve" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  // C2 trust verify: cross-org returns 404 (no existence disclosure).
  it("returns 404 when the proposal belongs to a different org", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue({
      ...draftedProposal,
      orgId: "other-org",
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });
    expect(res.statusCode).toBe(404);
    expect(mockPrisma.docUpdateProposal.updateMany).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 400 NO_DRAFT_BODY when draftBody is null (drafter abstained or pending)", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal); // draftBody=null
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("NO_DRAFT_BODY");
    expect(mockPrisma.docUpdateProposal.updateMany).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 400 MATCH_NOT_FRESHNESS_ELIGIBLE when the match was never trusted", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue({
      ...draftedProposal,
      match: { ...draftedProposal.match, status: "rejected" },
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("MATCH_NOT_FRESHNESS_ELIGIBLE");
    expect(mockPrisma.docUpdateProposal.updateMany).not.toHaveBeenCalled();
    await app.close();
  });

  // C2 trust verify: the consent gate blocks the approve flow before any
  // state mutation. docBodyToLLM=false → 403, no updateMany call.
  it("returns 403 CONSENT_REQUIRED when docBodyToLLM is false (default)", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(draftedProposal);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({ docBodyToLLM: false });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });
    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("CONSENT_REQUIRED");
    expect(mockPrisma.docUpdateProposal.updateMany).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 403 CONSENT_REQUIRED when OrganizationSettings row is missing entirely", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(draftedProposal);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it("flips to applying and returns 202 with writebackEnabled=false (F3a)", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(draftedProposal);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({ docBodyToLLM: true });
    mockPrisma.docUpdateProposal.updateMany.mockResolvedValue({ count: 1 });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });

    expect(res.statusCode).toBe(202);
    const body = JSON.parse(res.body);
    expect(body).toEqual({ applying: true, writebackEnabled: false });
    // The atomic flip must include `status: "open"` AND `version: <observed>`
    // in the where filter — together they are the double-fire guards (A5 + B12).
    expect(mockPrisma.docUpdateProposal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "proposal-1",
          status: "open",
          // B12 — optimistic-lock version check. baseProposal has version=0;
          // the where-clause forwards that value from the prior findUnique
          // so the updateMany only matches if no one else bumped version.
          version: 0,
        }),
        data: expect.objectContaining({
          status: "applying",
          appliedByClerkUserId: MOCK_USER_ID,
          // B12 — version bumped on every successful write.
          version: { increment: 1 },
        }),
      }),
    );
    await app.close();
  });

  // C2 trust verify: concurrent click → updateMany count=0 → 409, never
  // double-applies. This is the test that locks the atomic-flip contract.
  it("returns 409 STATUS_CONFLICT when the row already moved off open (concurrent approve)", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(draftedProposal);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({ docBodyToLLM: true });
    mockPrisma.docUpdateProposal.updateMany.mockResolvedValue({ count: 0 });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });

    expect(res.statusCode).toBe(409);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("STATUS_CONFLICT");
    await app.close();
  });

  // F2 — env flag OFF (default): even with consent + draft, NO enqueue.
  // The proposal sits in `applying` until the stuck reaper sweeps it.
  // ADR-004 — flag now flows through the toggle resolver which reads
  // process.env, not the legacy `config` import.
  it("F3a (writeback OFF) — flips to applying + returns writebackEnabled=false, does NOT enqueue", async () => {
    vi.stubEnv("ENABLE_CONFLUENCE_DRAFT_WRITEBACK", "false");
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(draftedProposal);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({ docBodyToLLM: true });
    mockPrisma.docUpdateProposal.updateMany.mockResolvedValue({ count: 1 });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ applying: true, writebackEnabled: false });
    expect(queueMocks.llmQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });
});

// F2 — Approve route enqueue flip behind the env flag. Mounted as its
// own describe so the configMock setup is contained; the parent describe
// asserts default-OFF behavior.
describe("POST /api/v1/proposals/:id/approve — F3b enqueue branch (F2)", () => {
  const draftedProposal = {
    id: "proposal-1",
    orgId: "org-1",
    matchId: "match-1",
    docSourceId: "ds-1",
    triggeringState: "stale" as const,
    status: "open" as const,
    changeSummary: "API renamed",
    relatedEventIds: [],
    dismissedReason: null,
    dismissedCategory: null,
    draftBody: "<p>drafted body</p>",
    draftBodyHash: "sha256-x",
    draftedAt: new Date(),
    draftSignalIds: ["s1"],
    draftEventIds: ["e1"],
    draftModel: "claude-sonnet-4-6",
    draftError: null,
    applyingAt: null,
    appliedAt: null,
    confluenceDraftLink: null,
    applyError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    docSource: { id: "ds-1", title: "T", url: null, provider: "confluence" as const, externalId: "page-1" },
    match: { id: "match-1", status: "auto_linked", repoId: "repo-1", specId: null, serviceId: null, score: 87 },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    sharedMocks.withEphemeralFetch.mockImplementation(async (_ctx, fetcher, processor) => {
      const content = await fetcher();
      return processor(content);
    });
    // ADR-004 — flag now flows through the toggle resolver which reads
    // process.env, not the legacy `config` import.
    vi.stubEnv("ENABLE_CONFLUENCE_DRAFT_WRITEBACK", "true");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("enqueues WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE with {orgId, proposalId} when flag is ON", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(draftedProposal);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({ docBodyToLLM: true });
    mockPrisma.docUpdateProposal.updateMany.mockResolvedValue({ count: 1 });
    queueMocks.llmQueueAdd.mockResolvedValue(undefined);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ applying: true, writebackEnabled: true });
    expect(queueMocks.llmQueueAdd).toHaveBeenCalledTimes(1);
    expect(queueMocks.llmQueueAdd).toHaveBeenCalledWith(
      "write-proposal-draft-to-confluence",
      { orgId: "org-1", proposalId: "proposal-1", parentRequestId: null },
      expect.objectContaining({ jobId: "writeProposal_org-1_proposal-1" }),
    );
    await app.close();
  });

  // F2 trust verify: enqueue failure rolls back the `applying` flip so the
  // UI doesn't show a stuck spinner waiting on a job that was never queued.
  it("rolls back the applying flip and returns 503 when enqueue fails", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(draftedProposal);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({ docBodyToLLM: true });
    mockPrisma.docUpdateProposal.updateMany.mockResolvedValueOnce({ count: 1 }); // initial flip
    queueMocks.llmQueueAdd.mockRejectedValueOnce(new Error("redis down"));
    mockPrisma.docUpdateProposal.updateMany.mockResolvedValueOnce({ count: 1 }); // rollback

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).error).toBe("ENQUEUE_FAILED");
    // Two updateMany calls: the flip and the rollback.
    expect(mockPrisma.docUpdateProposal.updateMany).toHaveBeenCalledTimes(2);
    // Rollback writes applyError=enqueue-failed so the UI can show Retry.
    const rollbackCall = mockPrisma.docUpdateProposal.updateMany.mock.calls[1]?.[0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(rollbackCall.data).toMatchObject({
      status: "open",
      applyingAt: null,
      applyError: "enqueue-failed",
    });
    expect(rollbackCall.where).toMatchObject({ id: "proposal-1", status: "applying" });
    await app.close();
  });

  it("still blocks when consent is OFF even with the env flag ON (consent gate comes first)", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(draftedProposal);
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({ docBodyToLLM: false });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/proposals/proposal-1/approve" });

    expect(res.statusCode).toBe(403);
    expect(queueMocks.llmQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("POST /api/v1/proposals/:id/dismiss", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    // vi.clearAllMocks wipes mock implementations — re-install the
    // passthrough so the route's withEphemeralFetch call still works.
    sharedMocks.withEphemeralFetch.mockImplementation(async (_ctx, fetcher, processor) => {
      const content = await fetcher();
      return processor(content);
    });
  });

  it("dismisses with a reason and returns the updated row", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);
    mockPrisma.docUpdateProposal.update.mockResolvedValue({
      ...baseProposal,
      status: "dismissed",
      dismissedReason: "irrelevant change",
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/proposals/proposal-1/dismiss",
      payload: { reason: "irrelevant change" },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe("dismissed");
    expect(body.dismissedReason).toBe("irrelevant change");
    await app.close();
  });

  it("requires a non-empty reason", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/proposals/proposal-1/dismiss",
      payload: { reason: "" },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("404s when the proposal belongs to a different org", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue({ ...baseProposal, orgId: "other-org" });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/proposals/proposal-1/dismiss",
      payload: { reason: "no" },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("404s when the proposal does not exist", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/proposals/missing/dismiss",
      payload: { reason: "no" },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  // E3-bridge tests: the frontend's reject dropdown sends a structured
  // `category` alongside `reason`. The backend now persists it to
  // dismissedCategory — these tests pin that contract so G1's eval-rubric
  // parser can rely on canonical values.
  it("accepts a `category` field and persists it to dismissedCategory", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);
    mockPrisma.docUpdateProposal.update.mockResolvedValue({
      ...baseProposal,
      status: "dismissed",
      dismissedReason: "low confidence",
      dismissedCategory: "low-confidence",
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/proposals/proposal-1/dismiss",
      payload: { reason: "low confidence", category: "low-confidence" },
    });

    expect(res.statusCode).toBe(200);
    expect(mockPrisma.docUpdateProposal.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "dismissed",
          dismissedReason: "low confidence",
          dismissedCategory: "low-confidence",
        }),
      }),
    );
    await app.close();
  });

  it("accepts all four canonical reject categories", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);
    mockPrisma.docUpdateProposal.update.mockResolvedValue(baseProposal);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    for (const cat of ["wrong-scope", "low-confidence", "out-of-date", "other"]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/proposals/proposal-1/dismiss",
        payload: { reason: `reject — ${cat}`, category: cat },
      });
      expect(res.statusCode).toBe(200);
    }
    await app.close();
  });

  it("rejects an unknown category value (Zod enum)", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/proposals/proposal-1/dismiss",
      payload: { reason: "irrelevant", category: "made-up-category" },
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.docUpdateProposal.update).not.toHaveBeenCalled();
    await app.close();
  });

  it("omits dismissedCategory from the update when no category is sent (back-compat with old clients)", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);
    mockPrisma.docUpdateProposal.update.mockResolvedValue(baseProposal);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "POST",
      url: "/api/v1/proposals/proposal-1/dismiss",
      payload: { reason: "no category" },
    });
    const updateCall = mockPrisma.docUpdateProposal.update.mock.calls[0]?.[0];
    expect(updateCall?.data).not.toHaveProperty("dismissedCategory");
    await app.close();
  });
});

// ────────────────────────────────────────────────────────────────────
// A1 — GET /api/v1/diagnostics/drafter-outcomes prompt-cache surface
// ────────────────────────────────────────────────────────────────────
//
// The endpoint reads DrafterRunLog rows and surfaces operator-visible
// cache-hit metrics. The formula has subtle semantics that need pinning:
//   • Only rows where AT LEAST ONE cache field is non-null count toward
//     cacheReportingRows (legacy rows + Haiku runs are excluded).
//   • cacheHitRate = sum(read) / sum(read + creation). Null when both
//     sums are zero (no signal in window).
//   • Sums use 0 for null individual values within a reporting row
//     (e.g. a hit row has read=N, creation=null → counted as 0 creation).

describe("GET /api/v1/diagnostics/drafter-outcomes — A1 cache telemetry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
  });

  /** Build a DrafterRunLog row with sensible defaults. */
  function logRow(over: Partial<{
    outcome: string;
    abstainReason: string | null;
    route: string;
    model: string;
    elapsedMs: number;
    inputBytes: number;
    outputBytes: number | null;
    cacheReadInputTokens: number | null;
    cacheCreationInputTokens: number | null;
  }> = {}) {
    return {
      outcome: "drafted",
      abstainReason: null,
      route: "drafter",
      model: "claude-sonnet-4-6",
      elapsedMs: 1000,
      inputBytes: 5000,
      outputBytes: 2000,
      cacheReadInputTokens: null,
      cacheCreationInputTokens: null,
      ...over,
    };
  }

  it("returns cacheHitRate null when no row in the window reports cache usage", async () => {
    mockPrisma.drafterRunLog.findMany.mockResolvedValue([
      logRow(),
      logRow({ outcome: "abstained", abstainReason: "invalid-output" }),
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/diagnostics/drafter-outcomes?since=24h",
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.cacheHitRate).toBeNull();
    expect(body.cacheReadInputTokens).toBe(0);
    expect(body.cacheCreationInputTokens).toBe(0);
    expect(body.cacheReportingRows).toBe(0);
    await app.close();
  });

  it("computes cacheHitRate = 1.0 when every reporting row is a pure hit (no creation)", async () => {
    mockPrisma.drafterRunLog.findMany.mockResolvedValue([
      logRow({ cacheReadInputTokens: 1188, cacheCreationInputTokens: 0 }),
      logRow({ cacheReadInputTokens: 1188, cacheCreationInputTokens: 0 }),
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/diagnostics/drafter-outcomes?since=24h",
    });
    const body = JSON.parse(res.body);
    expect(body.cacheHitRate).toBe(1);
    expect(body.cacheReadInputTokens).toBe(2376);
    expect(body.cacheCreationInputTokens).toBe(0);
    expect(body.cacheReportingRows).toBe(2);
    await app.close();
  });

  it("computes cacheHitRate = 0.0 when every reporting row is a cache write (no reads)", async () => {
    mockPrisma.drafterRunLog.findMany.mockResolvedValue([
      logRow({ cacheReadInputTokens: 0, cacheCreationInputTokens: 1188 }),
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/diagnostics/drafter-outcomes?since=24h",
    });
    const body = JSON.parse(res.body);
    expect(body.cacheHitRate).toBe(0);
    expect(body.cacheReadInputTokens).toBe(0);
    expect(body.cacheCreationInputTokens).toBe(1188);
    expect(body.cacheReportingRows).toBe(1);
    await app.close();
  });

  it("computes cacheHitRate correctly on a mixed window (writes + hits)", async () => {
    // 1 write (1188 creation) + 3 hits (1188 read each) →
    // read sum = 3564, creation sum = 1188, total = 4752
    // hitRate = 3564 / 4752 = 0.75
    mockPrisma.drafterRunLog.findMany.mockResolvedValue([
      logRow({ cacheReadInputTokens: 0, cacheCreationInputTokens: 1188 }),
      logRow({ cacheReadInputTokens: 1188, cacheCreationInputTokens: 0 }),
      logRow({ cacheReadInputTokens: 1188, cacheCreationInputTokens: 0 }),
      logRow({ cacheReadInputTokens: 1188, cacheCreationInputTokens: 0 }),
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/diagnostics/drafter-outcomes?since=24h",
    });
    const body = JSON.parse(res.body);
    expect(body.cacheHitRate).toBeCloseTo(0.75, 5);
    expect(body.cacheReadInputTokens).toBe(3564);
    expect(body.cacheCreationInputTokens).toBe(1188);
    expect(body.cacheReportingRows).toBe(4);
    await app.close();
  });

  it("excludes legacy + Haiku rows (all-null cache fields) from cacheReportingRows but keeps them in total", async () => {
    // 2 reporting rows + 3 non-reporting rows (Haiku / legacy).
    // The non-reporting ones MUST still appear in `total` for the
    // abstain-rate calculation, but MUST NOT skew cacheHitRate.
    mockPrisma.drafterRunLog.findMany.mockResolvedValue([
      logRow({ cacheReadInputTokens: 1000, cacheCreationInputTokens: 0 }),
      logRow({ cacheReadInputTokens: 1000, cacheCreationInputTokens: 0 }),
      logRow({ route: "drafter-fast" /* Haiku — no cache */ }),
      logRow({ route: "drafter-fast" /* Haiku — no cache */ }),
      logRow({ /* legacy pre-A1 row, all-null */ }),
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/diagnostics/drafter-outcomes?since=24h",
    });
    const body = JSON.parse(res.body);
    expect(body.total).toBe(5);
    expect(body.cacheReportingRows).toBe(2);
    expect(body.cacheHitRate).toBe(1);
    expect(body.cacheReadInputTokens).toBe(2000);
    expect(body.cacheCreationInputTokens).toBe(0);
    await app.close();
  });

  it("counts a row as reporting when EITHER cache field is non-null (handles partial reporting)", async () => {
    // Defensive: if Anthropic ever omits one of the two fields on a
    // cache-aware call, the row must still count. This guards against
    // a silent regression where one field comes through and the other
    // doesn't.
    mockPrisma.drafterRunLog.findMany.mockResolvedValue([
      logRow({ cacheReadInputTokens: 500, cacheCreationInputTokens: null }),
      logRow({ cacheReadInputTokens: null, cacheCreationInputTokens: 500 }),
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/diagnostics/drafter-outcomes?since=24h",
    });
    const body = JSON.parse(res.body);
    expect(body.cacheReportingRows).toBe(2);
    expect(body.cacheReadInputTokens).toBe(500);
    expect(body.cacheCreationInputTokens).toBe(500);
    expect(body.cacheHitRate).toBe(0.5);
    await app.close();
  });

  it("selects the new cache columns in the findMany query", async () => {
    mockPrisma.drafterRunLog.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "GET",
      url: "/api/v1/diagnostics/drafter-outcomes?since=24h",
    });
    expect(mockPrisma.drafterRunLog.findMany).toHaveBeenCalledOnce();
    const callArg = mockPrisma.drafterRunLog.findMany.mock.calls[0]![0];
    expect(callArg.select).toMatchObject({
      cacheReadInputTokens: true,
      cacheCreationInputTokens: true,
    });
    await app.close();
  });
});
