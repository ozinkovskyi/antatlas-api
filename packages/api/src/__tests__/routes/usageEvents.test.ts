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
const USER_ID = "user_test_usage_events";

const ORG_RESOLVED = {
  id: ORG_ID,
  name: "Acme",
  clerkOrgId: null,
  createdByClerkUserId: USER_ID,
  createdAt: new Date(),
  updatedAt: new Date(),
  members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: USER_ID }],
  settings: null,
};

const mockPrisma = vi.hoisted(() => ({
  organization: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
  },
  organizationMember: {
    count: vi.fn().mockResolvedValue(0),
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn(),
    upsert: vi.fn(),
    findUnique: vi.fn(),
  },
  orgUsageCounter: { findUnique: vi.fn() },
  aiUsageEvent: {
    findMany: vi.fn(),
    count: vi.fn(),
    aggregate: vi.fn(),
    groupBy: vi.fn(),
    findFirst: vi.fn(),
  },
  // Stubs for unrelated routes.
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

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({
    add: vi.fn().mockResolvedValue({ id: "j-1" }),
    close: vi.fn(),
    getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0 }),
  })),
}));

vi.mock("@clerk/fastify", () => ({
  clerkClient: { users: { getUserList: vi.fn().mockResolvedValue({ data: [] }) } },
}));

import { buildTestServer } from "../helpers/testServer.js";

function makeRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "evt-1",
    createdAt: new Date("2026-05-15T12:00:00.000Z"),
    role: "drafter",
    model: "claude-sonnet-4-6",
    inputTokens: 3000,
    outputTokens: 700,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    usdCostMicros: 19500, // $0.0195
    jobId: "job-1",
    anthropicMessageId: "msg_abc",
    ...overrides,
  };
}

describe("GET /api/v1/usage/events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findMany.mockResolvedValue([ORG_RESOLVED]);
    mockPrisma.organization.findFirst.mockResolvedValue(ORG_RESOLVED);
    mockPrisma.organizationMember.count.mockResolvedValue(1);
    mockPrisma.aiUsageEvent.findMany.mockResolvedValue([]);
    mockPrisma.aiUsageEvent.count.mockResolvedValue(0);
    mockPrisma.aiUsageEvent.aggregate.mockResolvedValue({
      _sum: {
        usdCostMicros: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    });
  });

  it("returns 401 unauthenticated", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/usage/events" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns paginated rows + totals + filtered sums on JSON path", async () => {
    mockPrisma.aiUsageEvent.findMany.mockResolvedValue([
      makeRow(),
      makeRow({ id: "evt-2", role: "linker", usdCostMicros: 3000 }),
    ]);
    mockPrisma.aiUsageEvent.count.mockResolvedValue(2);
    mockPrisma.aiUsageEvent.aggregate.mockResolvedValue({
      _sum: {
        usdCostMicros: 22500,
        inputTokens: 4200,
        outputTokens: 800,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    });

    const app = await buildTestServer({ getUserId: () => USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/usage/events" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.rows).toHaveLength(2);
    expect(body.rows[0]).toMatchObject({
      role: "drafter",
      model: "claude-sonnet-4-6",
      totalTokens: 3700,
      usdCost: "0.019500",
    });
    expect(body.total).toBe(2);
    expect(body.costUsdSum).toBe("0.0225");
    expect(body.tokensSum).toBe(5000);
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(50);
    await app.close();
  });

  it("scopes WHERE to the requesting org (org isolation)", async () => {
    const app = await buildTestServer({ getUserId: () => USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/usage/events" });

    expect(mockPrisma.aiUsageEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ orgId: ORG_ID }),
      }),
    );
    await app.close();
  });

  it("forwards the role filter to the WHERE clause", async () => {
    const app = await buildTestServer({ getUserId: () => USER_ID });
    await app.inject({
      method: "GET",
      url: "/api/v1/usage/events?role=linker,summarizer",
    });

    const call = mockPrisma.aiUsageEvent.findMany.mock.calls[0]?.[0] as {
      where: { role?: { in: string[] } };
    };
    expect(call.where.role).toEqual({ in: ["linker", "summarizer"] });
    await app.close();
  });

  it("paginates: page=2 sets the correct skip", async () => {
    const app = await buildTestServer({ getUserId: () => USER_ID });
    await app.inject({
      method: "GET",
      url: "/api/v1/usage/events?page=2&pageSize=20",
    });

    const call = mockPrisma.aiUsageEvent.findMany.mock.calls[0]?.[0] as {
      skip: number;
      take: number;
    };
    expect(call.skip).toBe(20);
    expect(call.take).toBe(20);
    await app.close();
  });

  it("returns CSV with header + row when format=csv", async () => {
    mockPrisma.aiUsageEvent.findMany.mockResolvedValue([
      makeRow({ jobId: "with,comma", anthropicMessageId: 'with "quote"' }),
    ]);

    const app = await buildTestServer({ getUserId: () => USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/usage/events?format=csv",
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toContain("attachment");
    const lines = res.body.trim().split("\n");
    expect(lines[0]).toContain("createdAt,role,model");
    expect(lines).toHaveLength(2);
    // CSV-escapes embedded commas/quotes
    expect(lines[1]).toContain('"with,comma"');
    expect(lines[1]).toContain('"with ""quote"""');
    await app.close();
  });

  it("rejects invalid query params with 400", async () => {
    const app = await buildTestServer({ getUserId: () => USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/usage/events?pageSize=99999",
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("clamps pageSize to max via zod schema (200)", async () => {
    const app = await buildTestServer({ getUserId: () => USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/usage/events?pageSize=200",
    });
    expect(res.statusCode).toBe(200);
    const call = mockPrisma.aiUsageEvent.findMany.mock.calls[0]?.[0] as { take: number };
    expect(call.take).toBe(200);
    await app.close();
  });
});
