import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn() },
  repository: { findMany: vi.fn(), findFirst: vi.fn(), delete: vi.fn(), findUnique: vi.fn() },
  file: { findMany: vi.fn() },
  gitHubConnection: { findFirst: vi.fn(), upsert: vi.fn(), findUnique: vi.fn() },
  // P2 sync-runs route
  // (extended below in freshnessSkipEvent + syncJob)
  // required by other routes registered in testServer
  freshnessScore: { groupBy: vi.fn(), findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
  confluencePage: { findMany: vi.fn(), count: vi.fn() },
  serviceNode: { findMany: vi.fn(), findFirst: vi.fn() },
  serviceEdge: { findMany: vi.fn() },
  trailEvent: { findMany: vi.fn(), findFirst: vi.fn() },
  slackConnection: { upsert: vi.fn(), findFirst: vi.fn() },
  champion: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
  confluenceConnection: { findFirst: vi.fn(), findUnique: vi.fn() },
  syncJob: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: "sj-1" }), update: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
  docCodeMatch: { groupBy: vi.fn() },
  docCodeRef: { groupBy: vi.fn() },
  freshnessSkipEvent: { groupBy: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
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
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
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

describe("GET /api/v1/repos/:id/diagnostics", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrgAuth(); });

  it("returns 404 when repo not found", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos/nope/diagnostics" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("flags 'needs_review backlog' when 0 trusted + N needs_review", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(MOCK_REPO);
    mockPrisma.syncJob.findFirst.mockResolvedValue({
      id: "sj-99",
      startedAt: new Date("2026-05-01T00:00:00Z"),
      completedAt: new Date("2026-05-01T00:05:00Z"),
      status: "done",
    });
    mockPrisma.docCodeMatch.groupBy.mockResolvedValue([
      { status: "needs_review", _count: { _all: 3 } },
      { status: "unmapped", _count: { _all: 1 } },
    ]);
    mockPrisma.docCodeRef.groupBy.mockResolvedValue([{ pageId: "p1" }, { pageId: "p2" }]);
    mockPrisma.confluencePage.count.mockResolvedValue(0);
    mockPrisma.freshnessSkipEvent.groupBy.mockResolvedValue([
      { reason: "NO_TRUSTED_MATCH", _count: { _all: 5 } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos/repo-1/diagnostics" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.matches).toEqual({
      auto_linked: 0,
      confirmed: 0,
      needs_review: 3,
      rejected: 0,
      deferred: 0,
      unmapped: 1,
    });
    expect(body.pagesLinked).toBe(2);
    expect(body.lastSyncSkipReasons.NO_TRUSTED_MATCH).toBe(5);
    expect(body.lastSync.id).toBe("sj-99");
    await app.close();
  });

  it("returns the happy path when trusted matches exist (no needs_review backlog)", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(MOCK_REPO);
    mockPrisma.syncJob.findFirst.mockResolvedValue({
      id: "sj-100",
      startedAt: new Date("2026-05-15T00:00:00Z"),
      completedAt: new Date("2026-05-15T00:01:00Z"),
      status: "done",
    });
    mockPrisma.docCodeMatch.groupBy.mockResolvedValue([
      { status: "auto_linked", _count: { _all: 4 } },
      { status: "confirmed", _count: { _all: 2 } },
    ]);
    mockPrisma.docCodeRef.groupBy.mockResolvedValue([{ pageId: "p1" }, { pageId: "p2" }, { pageId: "p3" }]);
    mockPrisma.confluencePage.count.mockResolvedValue(0);
    mockPrisma.freshnessSkipEvent.groupBy.mockResolvedValue([
      { reason: "NO_TRANSITION", _count: { _all: 1 } },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos/repo-1/diagnostics" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.matches.auto_linked).toBe(4);
    expect(body.matches.confirmed).toBe(2);
    expect(body.matches.needs_review).toBe(0);
    expect(body.pagesLinked).toBe(3);
    // Unfilled reasons default to 0 so the UI doesn't have to handle gaps.
    expect(body.lastSyncSkipReasons.NO_TRUSTED_MATCH).toBe(0);
    expect(body.lastSyncSkipReasons.NO_TRANSITION).toBe(1);
    expect(body.lastSync.status).toBe("done");
    await app.close();
  });

  it("scopes match aggregation to the requested repoId and orgId", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(MOCK_REPO);
    mockPrisma.syncJob.findFirst.mockResolvedValue(null);
    mockPrisma.docCodeMatch.groupBy.mockResolvedValue([]);
    mockPrisma.docCodeRef.groupBy.mockResolvedValue([]);
    mockPrisma.confluencePage.count.mockResolvedValue(0);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/repos/repo-1/diagnostics" });

    expect(mockPrisma.docCodeMatch.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1", repoId: "repo-1" },
      }),
    );
    await app.close();
  });

  it("returns null lastSync + empty histogram when repo has never synced", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue({ ...MOCK_REPO, lastSyncedAt: null });
    mockPrisma.syncJob.findFirst.mockResolvedValue(null);
    mockPrisma.docCodeMatch.groupBy.mockResolvedValue([]);
    mockPrisma.docCodeRef.groupBy.mockResolvedValue([]);
    mockPrisma.confluencePage.count.mockResolvedValue(0);
    // freshnessSkipEvent.groupBy is NOT invoked when lastSyncJob is null —
    // do not set a return value; the route resolves Promise.resolve([]) instead.

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos/repo-1/diagnostics" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.lastSync).toBeNull();
    expect(body.lastSyncSkipReasons.NO_TRUSTED_MATCH).toBe(0);
    expect(body.matches.auto_linked).toBe(0);
    await app.close();
  });
});

describe("GET /api/v1/repos/:id/sync-runs", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrgAuth(); });

  it("returns 404 when repo not found", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos/nope/sync-runs" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("joins sync rows with skip-reason histogram", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(MOCK_REPO);
    mockPrisma.syncJob.findMany.mockResolvedValue([
      {
        id: "sj-2",
        scope: "repo",
        status: "done",
        startedAt: new Date("2026-05-10T00:00:00Z"),
        completedAt: new Date("2026-05-10T00:01:00Z"),
      },
      {
        id: "sj-1",
        scope: "repo",
        status: "done",
        startedAt: new Date("2026-05-09T00:00:00Z"),
        completedAt: new Date("2026-05-09T00:01:30Z"),
      },
    ]);
    // syncJobId-tagged path returns nothing; the time-window fallback
    // attributes by occurredAt against run.startedAt boundaries.
    mockPrisma.freshnessSkipEvent.groupBy.mockResolvedValue([]);
    mockPrisma.freshnessSkipEvent.findMany.mockResolvedValue([
      { reason: "NO_TRUSTED_MATCH", occurredAt: new Date("2026-05-10T00:00:30Z") },
      { reason: "NO_TRUSTED_MATCH", occurredAt: new Date("2026-05-10T00:00:45Z") },
      { reason: "NO_RELEVANT_EVENTS", occurredAt: new Date("2026-05-09T00:00:10Z") },
    ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/repos/repo-1/sync-runs" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.runs).toHaveLength(2);
    expect(body.runs[0].id).toBe("sj-2");
    expect(body.runs[0].skipReasons.NO_TRUSTED_MATCH).toBe(2);
    expect(body.runs[1].skipReasons.NO_RELEVANT_EVENTS).toBe(1);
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
    // No opts.jobId — INGEST_REPOS uses auto-uuid + orgLock for
    // serialization. Deterministic jobId removed 2026-06-08 (24h
    // removeOnComplete.age was not a dedup TTL).
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "ingest-repos",
      expect.objectContaining({ orgId: "org-1", repoIds: ["repo-1"] }),
    );
    await app.close();
  });
});
