import { vi, describe, it, expect, beforeEach } from "vitest";

const mockConfig = vi.hoisted(() => ({
  CLERK_WEBHOOK_SECRET: "whsec_test",
  CLERK_SECRET_KEY: "sk_test_x",
  CLERK_PUBLISHABLE_KEY: "pk_test_x",
  PORT: 3001,
  NODE_ENV: "test",
  API_BASE_URL: "http://localhost:3001",
  FRONTEND_URL: "http://localhost:5173",
  DATABASE_URL: "postgresql://x/y",
  REDIS_HOST: "localhost",
  REDIS_PORT: 6379,
  GITHUB_APP_ID: "1",
  GITHUB_APP_NAME: "x",
  GITHUB_APP_PRIVATE_KEY: "x",
  GITHUB_CLIENT_ID: "x",
  GITHUB_CLIENT_SECRET: "x",
  GITHUB_WEBHOOK_SECRET: "x",
  CONFLUENCE_CLIENT_ID: "x",
  CONFLUENCE_CLIENT_SECRET: "x",
  CONFLUENCE_CALLBACK_URL: "http://x",
  ANTHROPIC_API_KEY: "x",
  ENCRYPTION_KEY: "0".repeat(64),
  ENABLE_CONFLUENCE_DRAFT_WRITEBACK: false,
}));
vi.mock("../../config.js", () => ({ config: mockConfig }));

const ORG_ID = "antatlas-org-1";
const USER_ID = "user_test_usage";

const ORG_WITH_SETTINGS = {
  id: ORG_ID,
  name: "Acme",
  clerkOrgId: null,
  createdByClerkUserId: USER_ID,
  createdAt: new Date(),
  updatedAt: new Date(),
  members: [
    { role: "Owner", joinedAt: new Date(), clerkUserId: USER_ID },
  ],
  settings: {
    memberCap: 5,
    // null on the row = falls through to the env-driven default
    // (10_000_000 unless DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS is set).
    monthlyTokenQuota: null,
    overageEnabled: false,
    overageHardCapMultiplier: 2,
    pilotMode: true,
  },
};

const mockPrisma = vi.hoisted(() => ({
  organization: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
  },
  organizationMember: {
    count: vi.fn().mockResolvedValue(3),
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn(),
    upsert: vi.fn(),
    findUnique: vi.fn(),
  },
  orgUsageCounter: { findUnique: vi.fn() },
  aiUsageEvent: {
    groupBy: vi.fn(),
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
    aggregate: vi.fn(),
  },
  // Stubs for unrelated routes wired by the test server bootstrap.
  freshnessScore: { groupBy: vi.fn(), findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
  confluencePage: { findMany: vi.fn() },
  confluenceConnection: { findFirst: vi.fn(), findUnique: vi.fn() },
  file: { findMany: vi.fn() },
  serviceNode: { findMany: vi.fn(), findFirst: vi.fn() },
  serviceEdge: { findMany: vi.fn() },
  trailEvent: { findMany: vi.fn(), findFirst: vi.fn() },
  slackConnection: { upsert: vi.fn(), findFirst: vi.fn() },
  champion: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
  syncJob: {
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue({ id: "sj-1" }),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  repository: { findFirst: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
  gitHubConnection: { findFirst: vi.fn(), upsert: vi.fn(), findUnique: vi.fn() },
  orgAuditEvent: { findMany: vi.fn().mockResolvedValue([]), create: vi.fn() },
  processedWebhookEvent: { create: vi.fn() },
}));
vi.mock("@prisma/client", () => ({ PrismaClient: vi.fn(() => mockPrisma) }));

const redisMock = vi.hoisted(() => ({
  setex: vi.fn(),
  get: vi.fn(),
  del: vi.fn(),
  set: vi.fn(),
  quit: vi.fn(),
}));
vi.mock("ioredis", () => ({ default: vi.fn(() => redisMock), Redis: vi.fn(() => redisMock) }));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "j-1" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({
    add: mockQueueAdd,
    close: vi.fn(),
    getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0 }),
  })),
}));

const mockClerkGetUserList = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ data: [] }),
);
vi.mock("@clerk/fastify", () => ({
  clerkClient: { users: { getUserList: mockClerkGetUserList } },
}));

import { buildTestServer } from "../helpers/testServer.js";

describe("GET /api/v1/usage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: orgContext resolves the user to ORG_WITH_SETTINGS.
    mockPrisma.organization.findMany.mockResolvedValue([ORG_WITH_SETTINGS]);
    mockPrisma.organization.findFirst.mockResolvedValue(ORG_WITH_SETTINGS);
    mockPrisma.organizationMember.count.mockResolvedValue(3);
  });

  it("returns 401 when unauthenticated", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/usage" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns zero usage for an org with no recorded calls this period", async () => {
    mockPrisma.orgUsageCounter.findUnique.mockResolvedValue(null);
    mockPrisma.aiUsageEvent.groupBy.mockResolvedValue([]);
    mockPrisma.aiUsageEvent.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/usage" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({
      used: 0,
      quota: 10_000_000, // env-default fallback when settings.monthlyTokenQuota is null
      hardCap: 20_000_000,
      pctUsed: 0,
      overageEnabled: false,
      pilotMode: true,
      callCount: 0,
      costUsdEstimated: "0.0000",
      lastCallAt: null,
      memberCap: 5,
      membersActive: 3,
      breakdownByRole: [],
    });
    expect(body.periodStart).toMatch(/^\d{4}-\d{2}-01T00:00:00.000Z$/);
    await app.close();
  });

  it("computes pctUsed and surfaces lastCallAt", async () => {
    const lastCallDate = new Date("2026-05-15T12:30:00.000Z");
    mockPrisma.orgUsageCounter.findUnique.mockResolvedValue({
      totalTokens: 1_237_400, // 12.374% of 10M
      totalCostMicros: 1500,
      callCount: 5,
      updatedAt: new Date(),
    });
    mockPrisma.aiUsageEvent.groupBy.mockResolvedValue([]);
    mockPrisma.aiUsageEvent.findFirst.mockResolvedValue({ createdAt: lastCallDate });

    const app = await buildTestServer({ getUserId: () => USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/usage" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.pctUsed).toBe(12.37); // rounded to 2 decimals
    expect(body.lastCallAt).toBe(lastCallDate.toISOString());
    await app.close();
  });

  it("clamps pctUsed at hardCapMultiplier × 100% (no infinite overage display)", async () => {
    mockPrisma.orgUsageCounter.findUnique.mockResolvedValue({
      totalTokens: 100_000_000, // 1000% of 10M quota — well above hardCap
      totalCostMicros: 1,
      callCount: 1,
      updatedAt: new Date(),
    });
    mockPrisma.aiUsageEvent.groupBy.mockResolvedValue([]);
    mockPrisma.aiUsageEvent.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/usage" });

    const body = JSON.parse(res.body);
    // Default hardCapMultiplier=2 → clamp at 200%
    expect(body.pctUsed).toBe(200);
    await app.close();
  });

  it("returns aggregated counter + per-role breakdown", async () => {
    mockPrisma.orgUsageCounter.findUnique.mockResolvedValue({
      totalTokens: 1500,
      totalCostMicros: 2500, // $0.0025
      callCount: 4,
      updatedAt: new Date(),
    });
    mockPrisma.aiUsageEvent.groupBy.mockResolvedValue([
      {
        role: "linker",
        _count: { _all: 3 },
        _sum: {
          inputTokens: 900,
          outputTokens: 300,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          usdCostMicros: 2200,
        },
      },
      {
        role: "summarizer",
        _count: { _all: 1 },
        _sum: {
          inputTokens: 200,
          outputTokens: 100,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          usdCostMicros: 300,
        },
      },
    ]);

    const app = await buildTestServer({ getUserId: () => USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/usage" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.used).toBe(1500);
    expect(body.callCount).toBe(4);
    expect(body.costUsdEstimated).toBe("0.0025");
    expect(body.breakdownByRole).toEqual([
      {
        role: "linker",
        callCount: 3,
        inputTokens: 900,
        outputTokens: 300,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUsd: "0.0022",
      },
      {
        role: "summarizer",
        callCount: 1,
        inputTokens: 200,
        outputTokens: 100,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUsd: "0.0003",
      },
    ]);
    await app.close();
  });

  it("falls back to default quota/cap when settings row is missing", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([
      { ...ORG_WITH_SETTINGS, settings: null },
    ]);
    mockPrisma.organization.findFirst.mockResolvedValue({
      ...ORG_WITH_SETTINGS,
      settings: null,
    });
    mockPrisma.orgUsageCounter.findUnique.mockResolvedValue(null);
    mockPrisma.aiUsageEvent.groupBy.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/usage" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    // settings is null entirely → falls through to env-default 10M.
    expect(body.quota).toBe(10_000_000);
    expect(body.memberCap).toBe(5);
    expect(body.overageEnabled).toBe(false);
    expect(body.pilotMode).toBe(true);
    await app.close();
  });

  it("honors a per-org override on monthlyTokenQuota (non-null in settings)", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([
      {
        ...ORG_WITH_SETTINGS,
        settings: { ...ORG_WITH_SETTINGS.settings, monthlyTokenQuota: 25_000_000 },
      },
    ]);
    mockPrisma.organization.findFirst.mockResolvedValue({
      ...ORG_WITH_SETTINGS,
      settings: { ...ORG_WITH_SETTINGS.settings, monthlyTokenQuota: 25_000_000 },
    });
    mockPrisma.orgUsageCounter.findUnique.mockResolvedValue(null);
    mockPrisma.aiUsageEvent.groupBy.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/usage" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.quota).toBe(25_000_000);
    expect(body.hardCap).toBe(50_000_000);
    await app.close();
  });

  it("env DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS overrides the shared constant default", async () => {
    const original = process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS;
    process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS = "15000000";
    try {
      mockPrisma.organization.findMany.mockResolvedValue([
        { ...ORG_WITH_SETTINGS, settings: null },
      ]);
      mockPrisma.organization.findFirst.mockResolvedValue({
        ...ORG_WITH_SETTINGS,
        settings: null,
      });
      mockPrisma.orgUsageCounter.findUnique.mockResolvedValue(null);
      mockPrisma.aiUsageEvent.groupBy.mockResolvedValue([]);

      const app = await buildTestServer({ getUserId: () => USER_ID });
      const res = await app.inject({ method: "GET", url: "/api/v1/usage" });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.quota).toBe(15_000_000);
      expect(body.hardCap).toBe(30_000_000);
      await app.close();
    } finally {
      if (original === undefined) {
        delete process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS;
      } else {
        process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS = original;
      }
    }
  });

  it("scopes the period to the current UTC month start", async () => {
    mockPrisma.orgUsageCounter.findUnique.mockResolvedValue(null);
    mockPrisma.aiUsageEvent.groupBy.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/usage" });

    const counterCall = mockPrisma.orgUsageCounter.findUnique.mock.calls[0]?.[0];
    expect(counterCall?.where?.orgId_periodStart?.orgId).toBe(ORG_ID);
    const ps: Date = counterCall?.where?.orgId_periodStart?.periodStart;
    expect(ps.getUTCDate()).toBe(1);
    expect(ps.getUTCHours()).toBe(0);
    expect(ps.getUTCMinutes()).toBe(0);
    await app.close();
  });
});
