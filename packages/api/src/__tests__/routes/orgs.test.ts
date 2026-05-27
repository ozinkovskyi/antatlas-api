import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  organizationMember: { create: vi.fn(), upsert: vi.fn(), updateMany: vi.fn() },
  orgAuditEvent: { create: vi.fn() },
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

// L2 — link-clerk endpoint calls clerkClient.organizations.getOrganizationMembershipList
// to validate the requesting user is an admin of the target Clerk Org. Mock
// the Clerk SDK so each test can drive happy-path, not-found, and not-admin.
const clerkMocks = vi.hoisted(() => ({
  getOrganizationMembershipList: vi.fn(),
}));
vi.mock("@clerk/fastify", async () => {
  const real = await vi.importActual<typeof import("@clerk/fastify")>("@clerk/fastify");
  return {
    ...real,
    clerkClient: {
      organizations: {
        getOrganizationMembershipList: clerkMocks.getOrganizationMembershipList,
      },
    },
  };
});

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
    mockPrisma.organization.findMany.mockResolvedValue([{ ...existing, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);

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

describe("PUT /api/v1/orgs/link-clerk (L2)", () => {
  // Owner-member + org row used as a happy-path baseline. Each test can
  // override fields it cares about (e.g. clerkOrgId already set).
  const BASE_ORG = {
    id: "org-1",
    name: "Acme",
    clerkOrgId: null as string | null,
    createdByClerkUserId: MOCK_USER_ID,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const BASE_MEMBER = {
    role: "Owner",
    joinedAt: new Date(),
    clerkUserId: MOCK_USER_ID,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // orgContext path: route uses findMany when no clerkOrgId header is set;
    // return [org] with members included so resolver picks it up.
    mockPrisma.organization.findMany.mockResolvedValue([
      { ...BASE_ORG, members: [BASE_MEMBER] },
    ]);
    // Cross-org uniqueness check: no other AntAtlas org owns the target id.
    mockPrisma.organization.findUnique.mockResolvedValue(null);
    // Final UPDATE returns the linked row.
    mockPrisma.organization.update.mockImplementation(async ({ data }: { data: { clerkOrgId: string } }) => ({
      ...BASE_ORG,
      clerkOrgId: data.clerkOrgId,
    }));
    mockPrisma.orgAuditEvent.create.mockResolvedValue({ id: "audit-1" });
  });

  it("happy path: validates Clerk admin membership and writes clerkOrgId + audit row", async () => {
    clerkMocks.getOrganizationMembershipList.mockResolvedValue({
      data: [{ publicUserData: { userId: MOCK_USER_ID }, role: "admin" }],
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: { clerkOrgId: "org_clerk_123" },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.org.clerkOrgId).toBe("org_clerk_123");
    expect(mockPrisma.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "org-1" },
        data: { clerkOrgId: "org_clerk_123" },
      }),
    );
    expect(mockPrisma.orgAuditEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: "org.clerk_linked" }),
      }),
    );
    await app.close();
  });

  it("accepts `org:admin` role (Clerk system-role v2 format)", async () => {
    clerkMocks.getOrganizationMembershipList.mockResolvedValue({
      data: [{ publicUserData: { userId: MOCK_USER_ID }, role: "org:admin" }],
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: { clerkOrgId: "org_clerk_abc" },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("idempotent: linking to the SAME clerkOrgId returns 200 unchanged", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([
      { ...BASE_ORG, clerkOrgId: "org_clerk_existing", members: [BASE_MEMBER] },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: { clerkOrgId: "org_clerk_existing" },
    });

    expect(res.statusCode).toBe(200);
    // Idempotent path: NO Clerk API call, NO update, NO audit row.
    expect(clerkMocks.getOrganizationMembershipList).not.toHaveBeenCalled();
    expect(mockPrisma.organization.update).not.toHaveBeenCalled();
    expect(mockPrisma.orgAuditEvent.create).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 409 ALREADY_LINKED when linking to a DIFFERENT clerkOrgId", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([
      { ...BASE_ORG, clerkOrgId: "org_clerk_old", members: [BASE_MEMBER] },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: { clerkOrgId: "org_clerk_new" },
    });

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toBe("ALREADY_LINKED");
    expect(mockPrisma.organization.update).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 404 when Clerk SDK throws (org doesn't exist / no access)", async () => {
    clerkMocks.getOrganizationMembershipList.mockRejectedValue(
      new Error("Resource not found"),
    );

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: { clerkOrgId: "org_clerk_missing" },
    });

    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error).toBe("CLERK_ORG_NOT_FOUND");
    await app.close();
  });

  it("returns 403 NOT_MEMBER_OF_CLERK_ORG when user isn't in the Clerk org", async () => {
    clerkMocks.getOrganizationMembershipList.mockResolvedValue({
      data: [{ publicUserData: { userId: "user_someone_else" }, role: "admin" }],
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: { clerkOrgId: "org_clerk_xyz" },
    });

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error).toBe("NOT_MEMBER_OF_CLERK_ORG");
    await app.close();
  });

  it("returns 403 NOT_ADMIN_OF_CLERK_ORG when user is a regular member, not admin", async () => {
    clerkMocks.getOrganizationMembershipList.mockResolvedValue({
      data: [{ publicUserData: { userId: MOCK_USER_ID }, role: "basic_member" }],
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: { clerkOrgId: "org_clerk_xyz" },
    });

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error).toBe("NOT_ADMIN_OF_CLERK_ORG");
    await app.close();
  });

  it("returns 409 CLERK_ORG_ALREADY_USED when another AntAtlas Org already owns this Clerk id", async () => {
    clerkMocks.getOrganizationMembershipList.mockResolvedValue({
      data: [{ publicUserData: { userId: MOCK_USER_ID }, role: "admin" }],
    });
    // findUnique returns a DIFFERENT AntAtlas org row already pointing at the
    // target clerkOrgId — fail closed.
    mockPrisma.organization.findUnique.mockResolvedValue({
      ...BASE_ORG,
      id: "org-OTHER",
      clerkOrgId: "org_clerk_xyz",
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: { clerkOrgId: "org_clerk_xyz" },
    });

    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toBe("CLERK_ORG_ALREADY_USED");
    expect(mockPrisma.organization.update).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 403 when caller is not an Owner (Approver tries to link)", async () => {
    mockPrisma.organization.findMany.mockResolvedValue([
      { ...BASE_ORG, members: [{ ...BASE_MEMBER, role: "Approver" }] },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: { clerkOrgId: "org_clerk_xyz" },
    });

    expect(res.statusCode).toBe(403);
    // requireRole rejection — should never reach the Clerk SDK or DB write.
    expect(clerkMocks.getOrganizationMembershipList).not.toHaveBeenCalled();
    expect(mockPrisma.organization.update).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 400 when clerkOrgId is missing from body", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("returns 401 when not authenticated", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/orgs/link-clerk",
      payload: { clerkOrgId: "org_x" },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

