import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
  organizationMember: { findMany: vi.fn() },
  // Stubs for unrelated routes that the test server still bootstraps.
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

describe("GET /api/v1/team/members", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue({
      ...MOCK_ORG,
      members: [{ role: "owner", joinedAt: new Date(), clerkUserId: MOCK_USER_ID }],
    });
    mockPrisma.organization.findMany.mockResolvedValue([
      { ...MOCK_ORG, members: [{ role: "owner", joinedAt: new Date(), clerkUserId: MOCK_USER_ID }] },
    ]);
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/team/members" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns members for the resolved org (active + deactivated, ordered)", async () => {
    mockPrisma.organizationMember.findMany.mockResolvedValue([
      {
        id: "m-1",
        clerkUserId: MOCK_USER_ID,
        role: "owner",
        joinedAt: new Date("2026-01-01T00:00:00Z"),
        deactivatedAt: null,
      },
      {
        id: "m-2",
        clerkUserId: "user_bob",
        role: "member",
        joinedAt: new Date("2026-02-01T00:00:00Z"),
        deactivatedAt: null,
      },
      {
        id: "m-3",
        clerkUserId: "user_alice",
        role: "member",
        joinedAt: new Date("2026-03-01T00:00:00Z"),
        deactivatedAt: new Date("2026-04-01T00:00:00Z"),
      },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/team/members" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.members).toHaveLength(3);
    expect(body.members[0]).toMatchObject({ clerkUserId: MOCK_USER_ID, role: "owner" });
    expect(mockPrisma.organizationMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1" },
        orderBy: [{ deactivatedAt: "asc" }, { joinedAt: "asc" }],
      }),
    );
    await app.close();
  });

  it("returns an empty list when the org has no members (defensive — should never happen post-A1 backfill)", async () => {
    mockPrisma.organizationMember.findMany.mockResolvedValue([]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/team/members" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ members: [] });
    await app.close();
  });
});
