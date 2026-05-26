import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn() },
  organizationMember: { create: vi.fn(), upsert: vi.fn(), updateMany: vi.fn() },
  $transaction: vi.fn(),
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

describe("POST /api/v1/orgs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 401 when not authenticated", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/orgs",
      payload: { name: "Acme Corp" },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns 201 and creates a new org", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(null);
    mockPrisma.organization.findMany.mockResolvedValue([]);
    const created = {
      id: "org-1",
      name: "Acme Corp",
      clerkOrgId: null,
      createdByClerkUserId: MOCK_USER_ID,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mockPrisma.organization.create.mockResolvedValue(created);
    // A3 — org creation now seeds the founding member row in the same tx.
    // Mock $transaction to run the callback against our mockPrisma, so the
    // tx.organization.create / tx.organizationMember.create calls are
    // routed through the same vi.fn() instances as direct prisma calls.
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: typeof mockPrisma) => unknown) => cb(mockPrisma));

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/orgs",
      payload: { name: "Acme Corp" },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.org.name).toBe("Acme Corp");
    await app.close();
  });

  it("returns 200 when org already exists", async () => {
    const existing = {
      id: "org-1",
      name: "Acme Corp",
      clerkOrgId: null,
      createdByClerkUserId: MOCK_USER_ID,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mockPrisma.organization.findFirst.mockResolvedValue(existing);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...existing, members: [{ role: "member", joinedAt: new Date(), clerkUserId: "test" }] }]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/orgs",
      payload: { name: "Acme Corp" },
    });

    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organization.create).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 400 for missing org name", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/orgs",
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

