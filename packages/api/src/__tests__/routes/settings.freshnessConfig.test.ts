import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn() },
  organizationSettings: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  // P3.B.7 — last-run history exposed at /settings/retention/last-run
  retentionSweepRun: { findFirst: vi.fn() },
  // Other tables touched by routes mounted on the test server
  gitHubConnection: { findUnique: vi.fn(), findFirst: vi.fn() },
  confluenceConnection: { findUnique: vi.fn() },
  slackConnection: { findUnique: vi.fn() },
  champion: { findMany: vi.fn(), create: vi.fn(), findFirst: vi.fn(), delete: vi.fn() },
  syncJob: { findFirst: vi.fn(), create: vi.fn() },
  repository: { findMany: vi.fn(), findFirst: vi.fn() },
  freshnessScore: { groupBy: vi.fn(), findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
  confluencePage: { findMany: vi.fn() },
  file: { findMany: vi.fn() },
  serviceNode: { findMany: vi.fn(), findFirst: vi.fn() },
  serviceEdge: { findMany: vi.fn() },
  trailEvent: { findMany: vi.fn(), findFirst: vi.fn() },
}));

vi.mock("@prisma/client", async () => {
  const actual = await vi.importActual<typeof import("@prisma/client")>("@prisma/client");
  return { ...actual, PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

const redisMock = vi.hoisted(() => ({
  setex: vi.fn(),
  get: vi.fn(),
  del: vi.fn(),
  set: vi.fn(),
  quit: vi.fn(),
}));
vi.mock("ioredis", () => ({
  default: vi.fn(() => redisMock),
  Redis: vi.fn(() => redisMock),
}));

import { buildTestServer } from "../helpers/testServer.js";

const MOCK_USER_ID = "user_test123";
const MOCK_ORG = {
  id: "org-1",
  name: "Acme",
  clerkOrgId: null,
  createdByClerkUserId: MOCK_USER_ID,
  createdAt: new Date(),
  updatedAt: new Date(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "member", joinedAt: new Date(), clerkUserId: "test" }] }]);
});

describe("GET /api/v1/settings/freshness-config", () => {
  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/freshness-config" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns shared defaults when no overrides exist", async () => {
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/freshness-config" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.defaults.relevanceThreshold).toBe(0.4);
    expect(body.defaults.driftingMaxDays).toBe(30);
    expect(body.defaults.categoryWeights.api).toBe(1.0);
    expect(body.defaults.noLLMMode).toBe(false);
    expect(body.overrides.relevanceThreshold).toBeNull();
    expect(body.overrides.categoryWeights).toBeNull();
    expect(body.resolved.relevanceThreshold).toBe(0.4);
    expect(body.resolved.noLLMMode).toBe(false);
    await app.close();
  });

  it("returns merged config when overrides exist", async () => {
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({
      orgId: "org-1",
      categoryWeights: { api: 0.7 },
      relevanceThreshold: 0.5,
      driftingMaxDays: 14,
      noLLMMode: true,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/freshness-config" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.overrides.relevanceThreshold).toBe(0.5);
    expect(body.resolved.relevanceThreshold).toBe(0.5);
    expect(body.resolved.driftingMaxDays).toBe(14);
    expect(body.resolved.categoryWeights.api).toBe(0.7);
    expect(body.resolved.categoryWeights.doc).toBe(0.6); // default fall-through
    expect(body.resolved.noLLMMode).toBe(true);
    await app.close();
  });
});

describe("PUT /api/v1/settings/freshness-config", () => {
  beforeEach(() => {
    mockPrisma.organizationSettings.upsert.mockResolvedValue({});
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/freshness-config",
      payload: {},
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("upserts category weights and returns the resolved config", async () => {
    // PUT calls findUnique once after the upsert to read back the merged
    // row. Override the persistent mock with the post-write state.
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({
      orgId: "org-1",
      categoryWeights: { api: 0.8, test: 0.2 },
      relevanceThreshold: null,
      driftingMaxDays: null,
      noLLMMode: false,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/freshness-config",
      payload: { categoryWeights: { api: 0.8, test: 0.2 } },
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organizationSettings.upsert).toHaveBeenCalledTimes(1);
    const upsertArg = mockPrisma.organizationSettings.upsert.mock.calls[0]![0];
    expect(upsertArg.where).toEqual({ orgId: "org-1" });
    expect(upsertArg.create.categoryWeights).toEqual({ api: 0.8, test: 0.2 });
    const body = JSON.parse(res.body);
    expect(body.resolved.categoryWeights.api).toBe(0.8);
    await app.close();
  });

  it("rejects out-of-range weights with 400", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/freshness-config",
      payload: { categoryWeights: { api: 1.5 } },
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.organizationSettings.upsert).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects unknown category keys with 400", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/freshness-config",
      payload: { categoryWeights: { unknown_cat: 0.5 } },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("accepts a partial payload — only sent fields are updated", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/freshness-config",
      payload: { relevanceThreshold: 0.6 },
    });
    expect(res.statusCode).toBe(200);
    const upsertArg = mockPrisma.organizationSettings.upsert.mock.calls[0]![0];
    expect(upsertArg.update).toEqual({ relevanceThreshold: 0.6 });
    expect(upsertArg.create.categoryWeights).toBeUndefined();
    await app.close();
  });

  it("treats explicit null as 'revert to default' (writes null)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/freshness-config",
      payload: { driftingMaxDays: null },
    });
    expect(res.statusCode).toBe(200);
    const upsertArg = mockPrisma.organizationSettings.upsert.mock.calls[0]![0];
    expect(upsertArg.update.driftingMaxDays).toBeNull();
    await app.close();
  });
});

describe("GET /api/v1/settings/retention/last-run (P3.B.7)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "member", joinedAt: new Date(), clerkUserId: "test" }] }]);
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/retention/last-run" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns null when no sweep has run yet for this org", async () => {
    mockPrisma.retentionSweepRun.findFirst.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/retention/last-run" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toBeNull();
    // The query must be org-scoped — verify the orgId filter survives.
    const where = mockPrisma.retentionSweepRun.findFirst.mock.calls[0]![0].where;
    expect(where.orgId).toBe(MOCK_ORG.id);
    await app.close();
  });

  it("returns the most recent sweep with all four delete counts and timing fields", async () => {
    mockPrisma.retentionSweepRun.findFirst.mockResolvedValue({
      id: "run-1",
      orgId: MOCK_ORG.id,
      startedAt: new Date("2026-05-02T03:00:00Z"),
      finishedAt: new Date("2026-05-02T03:00:01Z"),
      durationMs: 1000,
      repoChangeEventDeleted: 100,
      trailEventDeleted: 0,
      sourceFetchAuditDeleted: 42,
      matchDecisionLogDeleted: 0,
      errorMessage: null,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/retention/last-run" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      startedAt: "2026-05-02T03:00:00.000Z",
      finishedAt: "2026-05-02T03:00:01.000Z",
      durationMs: 1000,
      repoChangeEventDeleted: 100,
      trailEventDeleted: 0,
      sourceFetchAuditDeleted: 42,
      matchDecisionLogDeleted: 0,
      errorMessage: null,
    });
    // Order is most-recent-first
    const orderBy = mockPrisma.retentionSweepRun.findFirst.mock.calls[0]![0].orderBy;
    expect(orderBy).toEqual({ startedAt: "desc" });
    await app.close();
  });

  it("surfaces errorMessage when the last sweep failed", async () => {
    mockPrisma.retentionSweepRun.findFirst.mockResolvedValue({
      id: "run-2",
      orgId: MOCK_ORG.id,
      startedAt: new Date("2026-05-02T03:00:00Z"),
      finishedAt: new Date("2026-05-02T03:00:01Z"),
      durationMs: 50,
      repoChangeEventDeleted: 0,
      trailEventDeleted: 0,
      sourceFetchAuditDeleted: 0,
      matchDecisionLogDeleted: 0,
      errorMessage: "Postgres timeout",
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/retention/last-run" });
    const body = JSON.parse(res.body);
    expect(body.errorMessage).toBe("Postgres timeout");
    expect(body.repoChangeEventDeleted).toBe(0);
    await app.close();
  });
});
