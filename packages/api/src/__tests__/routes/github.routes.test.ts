import { vi, describe, it, expect, beforeEach } from "vitest";
import { createHmac } from "node:crypto";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), create: vi.fn() },
  repository: { findFirst: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
  gitHubConnection: { findFirst: vi.fn(), upsert: vi.fn(), findUnique: vi.fn() },
  // required stubs for other routes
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
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "job-1" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: mockQueueAdd, close: vi.fn() })),
}));

const redisMock = vi.hoisted(() => ({ setex: vi.fn(), get: vi.fn(), del: vi.fn(), set: vi.fn(), quit: vi.fn() }));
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

function setupOrg() {
  mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
}

function sign(payload: string): string {
  return "sha256=" + createHmac("sha256", "webhook_secret").update(payload).digest("hex");
}

// ─── Install URL ─────────────────────────────────────────────────────────────

describe("GET /api/v1/github/install-url", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrg(); });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/install-url" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns a GitHub App install URL", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/install-url" });

    expect(res.statusCode).toBe(200);
    const { url } = JSON.parse(res.body);
    expect(url).toContain("github.com/apps/test-app/installations/new");
    expect(url).toContain("state=");
    await app.close();
  });
});

// ─── Status ──────────────────────────────────────────────────────────────────

describe("GET /api/v1/github/status", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("returns connected: false when no org exists", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/status" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).connected).toBe(false);
    await app.close();
  });

  it("returns connected: false when no GitHub connection", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/status" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).connected).toBe(false);
    await app.close();
  });

  it("returns connected: true with accountLogin", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(MOCK_CONNECTION);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/status" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.connected).toBe(true);
    expect(body.accountLogin).toBe("acme");
    await app.close();
  });
});

// ─── Manage URL ──────────────────────────────────────────────────────────────

describe("GET /api/v1/github/manage-url", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrg(); });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/manage-url" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns 404 when org not found", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/manage-url" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("returns 404 when GitHub not connected", async () => {
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/manage-url" });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("returns the GitHub installation settings URL", async () => {
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(MOCK_CONNECTION);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/manage-url" });

    expect(res.statusCode).toBe(200);
    const { url } = JSON.parse(res.body);
    expect(url).toContain("github.com/settings/installations/999");
    await app.close();
  });
});

// ─── Callback ────────────────────────────────────────────────────────────────

describe("POST /api/v1/github/callback", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrg(); });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/github/callback",
      payload: { installationId: 123 },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("upserts GitHub connection and queues ingestion", async () => {
    mockPrisma.gitHubConnection.upsert.mockResolvedValue(MOCK_CONNECTION);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/github/callback",
      payload: { installationId: 999, accountLogin: "acme", accountType: "Organization" },
    });

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body).status).toBe("ingestion_started");
    expect(mockPrisma.gitHubConnection.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ installationId: BigInt(999), accountLogin: "acme" }),
      }),
    );
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "ingest-repos",
      expect.objectContaining({ orgId: "org-1", installationId: 999 }),
    );
    await app.close();
  });

  it("returns 400 for missing installationId", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/github/callback",
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

// ─── Webhook ─────────────────────────────────────────────────────────────────

describe("POST /api/v1/webhooks/github", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("returns 401 for invalid signature", async () => {
    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "ping", "x-hub-signature-256": "sha256=bad" },
      payload: "{}",
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns 401 for missing signature", async () => {
    const app = await buildTestServer();
    const payload = JSON.stringify({ action: "ping" });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "ping" },
      payload,
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("handles installation event and returns 200", async () => {
    const payload = JSON.stringify({ action: "created", installation: { id: 999 } });
    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "installation", "x-hub-signature-256": sign(payload) },
      payload,
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("queues PR webhook job when a PR is merged", async () => {
    const repo = { id: "repo-1", orgId: "org-1", githubRepoId: BigInt(555) };
    mockPrisma.repository.findFirst.mockResolvedValue(repo);

    const payload = JSON.stringify({
      action: "closed",
      number: 42,
      pull_request: {
        title: "feat: new thing",
        user: { login: "dev" },
        merged: true,
        merged_at: "2026-01-01T12:00:00Z",
      },
      repository: { id: 555, name: "api-service", full_name: "acme/api-service" },
    });

    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-hub-signature-256": sign(payload) },
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "process-pr-webhook",
      expect.objectContaining({ orgId: "org-1", repoId: "repo-1", prNumber: 42 }),
    );
    await app.close();
  });

  it("does not queue PR job when PR is closed but not merged", async () => {
    const payload = JSON.stringify({
      action: "closed",
      number: 1,
      pull_request: { title: "fix", user: { login: "dev" }, merged: false, merged_at: null },
      repository: { id: 555, name: "api", full_name: "acme/api" },
    });

    const app = await buildTestServer();
    await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-hub-signature-256": sign(payload) },
      payload,
    });

    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("deletes removed repos on installation_repositories event", async () => {
    mockPrisma.gitHubConnection.findFirst.mockResolvedValue(MOCK_CONNECTION);
    mockPrisma.repository.deleteMany.mockResolvedValue({ count: 1 });

    const payload = JSON.stringify({
      action: "removed",
      installation: { id: 999 },
      repositories_added: [],
      repositories_removed: [{ id: 111, name: "old-svc", full_name: "acme/old-svc" }],
    });

    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "installation_repositories", "x-hub-signature-256": sign(payload) },
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(mockPrisma.repository.deleteMany).toHaveBeenCalledWith({
      where: { orgId: "org-1", githubRepoId: { in: [BigInt(111)] } },
    });
    await app.close();
  });

  it("queues ingestion for added repos on installation_repositories event", async () => {
    mockPrisma.gitHubConnection.findFirst.mockResolvedValue(MOCK_CONNECTION);

    const payload = JSON.stringify({
      action: "added",
      installation: { id: 999 },
      repositories_added: [{ id: 222, name: "new-svc", full_name: "acme/new-svc", private: false }],
      repositories_removed: [],
    });

    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "installation_repositories", "x-hub-signature-256": sign(payload) },
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "ingest-repos",
      expect.objectContaining({ orgId: "org-1", installationId: 999 }),
    );
    await app.close();
  });

  it("does nothing on installation_repositories if connection not found", async () => {
    mockPrisma.gitHubConnection.findFirst.mockResolvedValue(null);

    const payload = JSON.stringify({
      action: "removed",
      installation: { id: 404 },
      repositories_added: [],
      repositories_removed: [{ id: 1, name: "x", full_name: "y/x" }],
    });

    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "installation_repositories", "x-hub-signature-256": sign(payload) },
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(mockPrisma.repository.deleteMany).not.toHaveBeenCalled();
    await app.close();
  });
});
