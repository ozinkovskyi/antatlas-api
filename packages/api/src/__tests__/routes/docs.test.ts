import { vi, describe, it, expect, beforeEach } from "vitest";

// POST /api/v1/docs/generate
//
// Specifically pinning the dryRun default — a regression here turned
// every dashboard-triggered generation into a no-op (worker defaults to
// dry-run, marks DocGeneration as "created" without writing anything to
// Confluence, the row hides from Undocumented, the user lands in a
// void). The fix flipped the API default to `dryRun: false` so the
// dashboard click is treated as the explicit publish intent it is.

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn() },
  confluenceSpace: { findFirst: vi.fn() },
  docGeneration: { findFirst: vi.fn() },
  // Belt-and-suspenders for other routes that register on the test server.
  repository: { findMany: vi.fn() },
  file: { findMany: vi.fn() },
  gitHubConnection: { findFirst: vi.fn(), findUnique: vi.fn() },
  freshnessScore: { groupBy: vi.fn(), findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
  confluencePage: { findMany: vi.fn() },
  serviceNode: { findMany: vi.fn(), findFirst: vi.fn() },
  serviceEdge: { findMany: vi.fn() },
  trailEvent: { findMany: vi.fn(), findFirst: vi.fn() },
  slackConnection: { upsert: vi.fn(), findFirst: vi.fn() },
  champion: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
  confluenceConnection: { findFirst: vi.fn(), findUnique: vi.fn() },
  syncJob: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "sj-1" }), update: vi.fn() },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "job-1" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: mockQueueAdd, close: vi.fn() })),
}));

const redisMock = vi.hoisted(() => ({ set: vi.fn(), get: vi.fn(), del: vi.fn(), quit: vi.fn(), setex: vi.fn() }));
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
const MOCK_SPACE = { id: "space-1", orgId: "org-1", confluenceSpaceId: "spc-1", key: "API", name: "API Reference" };

function setupHappyPath() {
  mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "member", joinedAt: new Date(), clerkUserId: "test" }] }]);
  mockPrisma.confluenceSpace.findFirst.mockResolvedValue(MOCK_SPACE);
  mockPrisma.docGeneration.findFirst.mockResolvedValue(null);
}

describe("POST /api/v1/docs/generate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupHappyPath();
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/docs/generate",
      payload: { spaceId: "space-1" },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  // The bug fix: dashboard clicks omit `dryRun` in the body, and the
  // worker's safety default treats undefined as dry-run. Without the API
  // override, the user generates into a void.
  it("defaults dryRun to FALSE when body omits it (regression guard for the dry-run void bug)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/docs/generate",
      payload: { spaceId: "space-1", serviceNodeIds: ["node-1"] },
    });
    expect(res.statusCode).toBe(202);
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    const enqueued = mockQueueAdd.mock.calls[0]![1];
    expect(enqueued.dryRun).toBe(false);
    expect(enqueued.spaceId).toBe("space-1");
    expect(enqueued.serviceNodeIds).toEqual(["node-1"]);
    await app.close();
  });

  it("respects an explicit dryRun=true (internal/test callers can still opt in)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/docs/generate",
      payload: { spaceId: "space-1", dryRun: true },
    });
    expect(res.statusCode).toBe(202);
    expect(mockQueueAdd.mock.calls[0]![1].dryRun).toBe(true);
    await app.close();
  });

  it("respects an explicit dryRun=false (publishes for real)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/docs/generate",
      payload: { spaceId: "space-1", dryRun: false },
    });
    expect(res.statusCode).toBe(202);
    expect(mockQueueAdd.mock.calls[0]![1].dryRun).toBe(false);
    await app.close();
  });

  it("forwards parentPageId + serviceNodeIds straight through to the queue payload", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "POST",
      url: "/api/v1/docs/generate",
      payload: {
        spaceId: "space-1",
        parentPageId: "parent-42",
        serviceNodeIds: ["node-1", "node-2"],
      },
    });
    const enqueued = mockQueueAdd.mock.calls[0]![1];
    expect(enqueued.parentPageId).toBe("parent-42");
    expect(enqueued.serviceNodeIds).toEqual(["node-1", "node-2"]);
    expect(enqueued.orgId).toBe("org-1");
    await app.close();
  });

  it("returns 400 when the space doesn't belong to the org (cross-tenant guard)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    mockPrisma.confluenceSpace.findFirst.mockResolvedValue(null);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/docs/generate",
      payload: { spaceId: "stolen-space" },
    });
    expect(res.statusCode).toBe(400);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 409 when a generation is already running (duplicate guard)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    mockPrisma.docGeneration.findFirst.mockResolvedValue({
      id: "g-1",
      orgId: "org-1",
      status: "generating",
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/docs/generate",
      payload: { spaceId: "space-1" },
    });
    expect(res.statusCode).toBe(409);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });
});
