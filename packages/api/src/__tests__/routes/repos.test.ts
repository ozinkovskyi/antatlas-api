import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), create: vi.fn() },
  repository: { findMany: vi.fn(), findFirst: vi.fn(), delete: vi.fn(), findUnique: vi.fn() },
  file: { findMany: vi.fn() },
  gitHubConnection: { findFirst: vi.fn(), upsert: vi.fn(), findUnique: vi.fn() },
  // required by other routes registered in testServer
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
  name: "Acme Corp",
  clerkOrgId: null,
  createdByClerkUserId: MOCK_USER_ID,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const MOCK_CONNECTION = {
  id: "conn-1",
  orgId: "org-1",
  installationId: BigInt(999),
  accountLogin: "acme",
  accountType: "Organization",
  permissions: {},
  createdAt: new Date(),
  updatedAt: new Date(),
};
// Remove the duplicate mockResolvedValue call from beforeEach (hoisted mock already has default)
const MOCK_REPO = {
  id: "repo-1",
  orgId: "org-1",
  name: "api-service",
  fullName: "acme/api-service",
  defaultBranch: "main",
  language: "TypeScript",
  fileCount: 42,
  lastSyncedAt: new Date("2026-03-01T00:00:00Z"),
  updatedAt: new Date(),
};

function setupOrgAuth() {
  mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
}

describe("GET /api/v1/repos", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrgAuth(); });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns list of repos for the org", async () => {
    mockPrisma.repository.findMany.mockResolvedValue([MOCK_REPO]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.repos).toHaveLength(1);
    expect(body.repos[0].name).toBe("api-service");
    expect(body.repos[0].fileCount).toBe(42);
    await app.close();
  });

  it("returns empty array when org has no repos", async () => {
    mockPrisma.repository.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).repos).toHaveLength(0);
    await app.close();
  });
});

describe("GET /api/v1/repos/:id", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrgAuth(); });

  it("returns 404 when repo not found", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos/nonexistent" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("returns the repo when found", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(MOCK_REPO);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos/repo-1" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).repo.name).toBe("api-service");
    await app.close();
  });
});

describe("DELETE /api/v1/repos/:id", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrgAuth(); });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "DELETE", url: "/api/v1/repos/repo-1" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns 404 when repo not found", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "DELETE", url: "/api/v1/repos/nonexistent" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("deletes repo and returns 204", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(MOCK_REPO);
    mockPrisma.repository.delete.mockResolvedValue(MOCK_REPO);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "DELETE", url: "/api/v1/repos/repo-1" });

    expect(res.statusCode).toBe(204);
    expect(mockPrisma.repository.delete).toHaveBeenCalledWith({
      where: { id: "repo-1" },
    });
    await app.close();
  });

  it("only deletes repos belonging to the authenticated org", async () => {
    // findFirst scoped to orgId returns null → 404
    mockPrisma.repository.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "DELETE", url: "/api/v1/repos/other-org-repo" });

    expect(res.statusCode).toBe(404);
    expect(mockPrisma.repository.delete).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("POST /api/v1/repos/:id/sync", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrgAuth(); });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "POST", url: "/api/v1/repos/repo-1/sync" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns 404 when repo not found", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/repos/nonexistent/sync" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("returns 400 when GitHub not connected", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue({
      ...MOCK_REPO,
      org: { ...MOCK_ORG, githubConnection: null },
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/repos/repo-1/sync" });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("queues ingestion job and returns 202", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue({
      ...MOCK_REPO,
      org: { ...MOCK_ORG, githubConnection: MOCK_CONNECTION },
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/repos/repo-1/sync" });

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).status).toBe("sync_started");
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "ingest-repos",
      expect.objectContaining({ orgId: "org-1", repoIds: ["repo-1"] }),
    );
    await app.close();
  });
});
