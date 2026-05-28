import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
  organizationMember: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    count: vi.fn(),
  },
  orgAuditEvent: {
    create: vi.fn().mockResolvedValue({ id: "ae-1" }),
    findMany: vi.fn().mockResolvedValue([]),
  },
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
    // v2 — default safe values; individual tests override as needed.
    mockPrisma.organizationMember.count.mockResolvedValue(0);
    mockPrisma.orgAuditEvent.findMany.mockResolvedValue([]);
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
        role: "Owner",
        joinedAt: new Date("2026-02-01T00:00:00Z"),
        deactivatedAt: null,
      },
      {
        id: "m-3",
        clerkUserId: "user_alice",
        role: "Owner",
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
    // v2 — response now also exposes member-cap state for the dashboard.
    expect(body).toMatchObject({
      memberCap: 5,
      pendingRejections: [],
    });
    expect(body.membersActive).toBeGreaterThanOrEqual(0);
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
    mockPrisma.organizationMember.count.mockResolvedValue(0);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/team/members" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.members).toEqual([]);
    expect(body.membersActive).toBe(0);
    expect(body.memberCap).toBe(5);
    expect(body.pendingRejections).toEqual([]);
    await app.close();
  });

  it("surfaces recent cap-rejection audit rows as pendingRejections", async () => {
    mockPrisma.organizationMember.findMany.mockResolvedValue([]);
    mockPrisma.organizationMember.count.mockResolvedValue(5);
    mockPrisma.orgAuditEvent.findMany.mockResolvedValue([
      {
        id: "ae-99",
        createdAt: new Date("2026-05-25T10:00:00Z"),
        metadata: { clerkUserId: "user_blocked", clerkOrgId: "clerk_x", memberCap: 5 },
      },
    ]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/team/members" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.pendingRejections).toEqual([
      {
        id: "ae-99",
        rejectedAt: "2026-05-25T10:00:00.000Z",
        clerkUserId: "user_blocked",
      },
    ]);
    expect(mockPrisma.orgAuditEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          action: "membership.rejected.cap",
        }),
        take: 10,
      }),
    );
    await app.close();
  });
});

describe("PATCH /api/v1/team/members/:id (B11 role mgmt)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Caller is Owner so requireRole passes.
    mockPrisma.organization.findFirst.mockResolvedValue({
      ...MOCK_ORG,
      members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: MOCK_USER_ID }],
    });
    mockPrisma.organization.findMany.mockResolvedValue([
      { ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: MOCK_USER_ID }] },
    ]);
  });

  it("promotes a Viewer to Approver", async () => {
    mockPrisma.organizationMember.findUnique.mockResolvedValue({
      id: "m-bob",
      orgId: "org-1",
      clerkUserId: "user_bob",
      role: "Viewer",
      deactivatedAt: null,
    });
    mockPrisma.organizationMember.update.mockResolvedValue({
      id: "m-bob",
      clerkUserId: "user_bob",
      role: "Approver",
      joinedAt: new Date(),
      deactivatedAt: null,
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PATCH",
      url: "/api/v1/team/members/m-bob",
      payload: { role: "Approver" },
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organizationMember.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { role: "Approver" } }),
    );
    expect(mockPrisma.orgAuditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "member.role.changed",
          metadata: expect.objectContaining({ from: "Viewer", to: "Approver" }),
        }),
      }),
    );
    await app.close();
  });

  it("403 when caller is Viewer (not Owner)", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue({
      ...MOCK_ORG,
      members: [{ role: "Viewer", joinedAt: new Date(), clerkUserId: MOCK_USER_ID }],
    });
    mockPrisma.organization.findMany.mockResolvedValue([
      { ...MOCK_ORG, members: [{ role: "Viewer", joinedAt: new Date(), clerkUserId: MOCK_USER_ID }] },
    ]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PATCH",
      url: "/api/v1/team/members/m-bob",
      payload: { role: "Approver" },
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error).toBe("INSUFFICIENT_ROLE");
    await app.close();
  });

  it("400 LAST_OWNER guard — demoting the only Owner is rejected", async () => {
    mockPrisma.organizationMember.findUnique.mockResolvedValue({
      id: "m-me",
      orgId: "org-1",
      clerkUserId: MOCK_USER_ID,
      role: "Owner",
      deactivatedAt: null,
    });
    mockPrisma.organizationMember.count.mockResolvedValue(0);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PATCH",
      url: "/api/v1/team/members/m-me",
      payload: { role: "Viewer" },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("LAST_OWNER");
    expect(mockPrisma.organizationMember.update).not.toHaveBeenCalled();
    await app.close();
  });

  it("404 when member is in another org (cross-org guard)", async () => {
    mockPrisma.organizationMember.findUnique.mockResolvedValue({
      id: "m-foreign",
      orgId: "org-other",
      clerkUserId: "user_foreign",
      role: "Viewer",
      deactivatedAt: null,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PATCH",
      url: "/api/v1/team/members/m-foreign",
      payload: { role: "Approver" },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("400 for invalid role string", async () => {
    mockPrisma.organizationMember.findUnique.mockResolvedValue({
      id: "m-bob",
      orgId: "org-1",
      clerkUserId: "user_bob",
      role: "Viewer",
      deactivatedAt: null,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PATCH",
      url: "/api/v1/team/members/m-bob",
      payload: { role: "Wizard" },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe("DELETE /api/v1/team/members/:id (B11 soft-delete)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue({
      ...MOCK_ORG,
      members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: MOCK_USER_ID }],
    });
    mockPrisma.organization.findMany.mockResolvedValue([
      { ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: MOCK_USER_ID }] },
    ]);
  });

  it("soft-deletes by setting deactivatedAt", async () => {
    mockPrisma.organizationMember.findUnique.mockResolvedValue({
      id: "m-bob",
      orgId: "org-1",
      clerkUserId: "user_bob",
      role: "Viewer",
      deactivatedAt: null,
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "DELETE", url: "/api/v1/team/members/m-bob" });
    expect(res.statusCode).toBe(204);
    expect(mockPrisma.organizationMember.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "m-bob" },
        data: { deactivatedAt: expect.any(Date) },
      }),
    );
    await app.close();
  });

  it("400 LAST_OWNER — cannot remove the only Owner", async () => {
    mockPrisma.organizationMember.findUnique.mockResolvedValue({
      id: "m-me",
      orgId: "org-1",
      clerkUserId: MOCK_USER_ID,
      role: "Owner",
      deactivatedAt: null,
    });
    mockPrisma.organizationMember.count.mockResolvedValue(0);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "DELETE", url: "/api/v1/team/members/m-me" });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("LAST_OWNER");
    expect(mockPrisma.organizationMember.update).not.toHaveBeenCalled();
    await app.close();
  });

  it("409 ALREADY_DEACTIVATED on re-delete", async () => {
    mockPrisma.organizationMember.findUnique.mockResolvedValue({
      id: "m-old",
      orgId: "org-1",
      clerkUserId: "user_old",
      role: "Viewer",
      deactivatedAt: new Date("2026-01-01"),
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "DELETE", url: "/api/v1/team/members/m-old" });
    expect(res.statusCode).toBe(409);
    await app.close();
  });
});
