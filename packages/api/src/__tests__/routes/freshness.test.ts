import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), create: vi.fn() },
  freshnessScore: { groupBy: vi.fn(), findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
  confluencePage: { findMany: vi.fn() },
  repository: { findMany: vi.fn(), findFirst: vi.fn() },
  file: { findMany: vi.fn() },
  serviceNode: { findMany: vi.fn(), findFirst: vi.fn() },
  serviceEdge: { findMany: vi.fn() },
  trailEvent: { findMany: vi.fn(), findFirst: vi.fn() },
  slackConnection: { upsert: vi.fn(), findFirst: vi.fn() },
  champion: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
  gitHubConnection: { findFirst: vi.fn(), upsert: vi.fn() },
  confluenceConnection: { findFirst: vi.fn() },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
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
      space: { key: "SVC", name: "Service Docs" },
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
      relatedCommits: [],
      page: {
        title: "API Docs",
        confluencePageId: "cf-2",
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
});
