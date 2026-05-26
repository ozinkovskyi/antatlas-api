import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn() },
  sourceFetchAudit: {
    findMany: vi.fn(),
    count: vi.fn(),
  },
  orgAuditEvent: {
    findMany: vi.fn(),
    count: vi.fn(),
  },
}));

const mockClerkGetUserList = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ data: [] }),
);
vi.mock("@clerk/fastify", () => ({
  clerkClient: { users: { getUserList: mockClerkGetUserList } },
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

function makeRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "audit-1",
    orgId: "org-1",
    jobId: "job-x",
    jobName: "ingest-repos",
    provider: "github",
    resource: "src/index.ts",
    bytes: 1024,
    durationMs: 42,
    result: "ok",
    errorMessage: null,
    fetchedAt: new Date("2026-05-01T12:00:00Z"),
    retainedUntil: null,
    ...overrides,
  };
}

describe("GET /api/v1/audit/source-fetches", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "member", joinedAt: new Date(), clerkUserId: "test" }] }]);
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/audit/source-fetches" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns empty list with total=0 when no audits exist", async () => {
    mockPrisma.sourceFetchAudit.findMany.mockResolvedValue([]);
    mockPrisma.sourceFetchAudit.count.mockResolvedValue(0);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/audit/source-fetches" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toEqual({ items: [], total: 0, page: 1, pageSize: 50 });
    await app.close();
  });

  it("returns audit rows scoped to the requesting org", async () => {
    mockPrisma.sourceFetchAudit.findMany.mockResolvedValue([makeRow()]);
    mockPrisma.sourceFetchAudit.count.mockResolvedValue(1);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/audit/source-fetches" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.total).toBe(1);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      id: "audit-1",
      jobName: "ingest-repos",
      provider: "github",
      resource: "src/index.ts",
      bytes: 1024,
      result: "ok",
      retainedUntil: null,
    });
    expect(mockPrisma.sourceFetchAudit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ orgId: "org-1" }),
        orderBy: { fetchedAt: "desc" },
        skip: 0,
        take: 50,
      }),
    );
    await app.close();
  });

  it("applies provider filter", async () => {
    mockPrisma.sourceFetchAudit.findMany.mockResolvedValue([]);
    mockPrisma.sourceFetchAudit.count.mockResolvedValue(0);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/audit/source-fetches?provider=confluence" });

    expect(mockPrisma.sourceFetchAudit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ orgId: "org-1", provider: "confluence" }),
      }),
    );
    await app.close();
  });

  it("applies result filter and rejects unknown values", async () => {
    mockPrisma.sourceFetchAudit.findMany.mockResolvedValue([]);
    mockPrisma.sourceFetchAudit.count.mockResolvedValue(0);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });

    await app.inject({ method: "GET", url: "/api/v1/audit/source-fetches?result=error" });
    expect(mockPrisma.sourceFetchAudit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ result: "error" }),
      }),
    );

    const bad = await app.inject({ method: "GET", url: "/api/v1/audit/source-fetches?result=lolwat" });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);

    await app.close();
  });

  it("applies date-range filters", async () => {
    mockPrisma.sourceFetchAudit.findMany.mockResolvedValue([]);
    mockPrisma.sourceFetchAudit.count.mockResolvedValue(0);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "GET",
      url: "/api/v1/audit/source-fetches?since=2026-04-01T00:00:00Z&until=2026-05-01T00:00:00Z",
    });

    const call = mockPrisma.sourceFetchAudit.findMany.mock.calls[0]![0] as {
      where: { fetchedAt: { gte: Date; lte: Date } };
    };
    expect(call.where.fetchedAt.gte).toEqual(new Date("2026-04-01T00:00:00Z"));
    expect(call.where.fetchedAt.lte).toEqual(new Date("2026-05-01T00:00:00Z"));
    await app.close();
  });

  it("respects pagination params", async () => {
    mockPrisma.sourceFetchAudit.findMany.mockResolvedValue([]);
    mockPrisma.sourceFetchAudit.count.mockResolvedValue(120);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/audit/source-fetches?page=3&pageSize=10",
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ total: 120, page: 3, pageSize: 10 });
    expect(mockPrisma.sourceFetchAudit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 20, take: 10 }),
    );
    await app.close();
  });
});

describe("GET /api/v1/audit/events (B2)", () => {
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
    const res = await app.inject({ method: "GET", url: "/api/v1/audit/events" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns events DESC by createdAt, joined with Clerk display names", async () => {
    mockPrisma.orgAuditEvent.findMany.mockResolvedValue([
      {
        id: "ev-1",
        orgId: "org-1",
        userId: "user_alice",
        action: "settings.slack.updated",
        entityType: null,
        entityId: null,
        metadata: { channel: "#docs" },
        createdAt: new Date("2026-05-26T12:00:00Z"),
      },
      {
        id: "ev-2",
        orgId: "org-1",
        userId: null,
        action: "system.cleanup",
        entityType: null,
        entityId: null,
        metadata: null,
        createdAt: new Date("2026-05-26T11:00:00Z"),
      },
    ]);
    mockPrisma.orgAuditEvent.count.mockResolvedValue(2);
    mockClerkGetUserList.mockResolvedValue({
      data: [{ id: "user_alice", firstName: "Alice", lastName: "Lee", emailAddresses: [] }],
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/audit/events" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.total).toBe(2);
    expect(body.items[0].actor).toEqual({
      clerkUserId: "user_alice",
      displayName: "Alice Lee",
    });
    expect(body.items[1].actor).toBeNull(); // system-triggered
    expect(mockPrisma.orgAuditEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1" },
        orderBy: { createdAt: "desc" },
      }),
    );
    await app.close();
  });

  it("filters by actionPrefix and since", async () => {
    mockPrisma.orgAuditEvent.findMany.mockResolvedValue([]);
    mockPrisma.orgAuditEvent.count.mockResolvedValue(0);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "GET",
      url: "/api/v1/audit/events?actionPrefix=settings.&since=2026-05-20T00:00:00Z",
    });
    expect(mockPrisma.orgAuditEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          action: { startsWith: "settings." },
          createdAt: { gte: expect.any(Date) },
        }),
      }),
    );
    await app.close();
  });

  it("respects pagination params", async () => {
    mockPrisma.orgAuditEvent.findMany.mockResolvedValue([]);
    mockPrisma.orgAuditEvent.count.mockResolvedValue(0);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/audit/events?page=3&pageSize=10" });
    expect(mockPrisma.orgAuditEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 20, take: 10 }),
    );
    await app.close();
  });
});
