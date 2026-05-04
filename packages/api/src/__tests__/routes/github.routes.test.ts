import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";

const mockFsWriteFile = vi.hoisted(() => vi.fn());
vi.mock("fs/promises", () => ({
  default: { writeFile: mockFsWriteFile },
  writeFile: mockFsWriteFile,
}));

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

const mockGetInstallationToken = vi.hoisted(() => vi.fn());
const mockListInstallationRepos = vi.hoisted(() => vi.fn());
vi.mock("../../services/github.service.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../services/github.service.js")>();
  return {
    ...real,
    getInstallationToken: mockGetInstallationToken,
    listInstallationRepos: mockListInstallationRepos,
  };
});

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

  it("queues processPushEvent on a push to a known repo (P1.2b)", async () => {
    const repo = { id: "repo-1", orgId: "org-1", githubRepoId: BigInt(555) };
    mockPrisma.repository.findFirst.mockResolvedValue(repo);

    const payload = JSON.stringify({
      ref: "refs/heads/main",
      before: "before123",
      after: "c2sha",
      created: false,
      deleted: false,
      forced: false,
      commits: [
        {
          id: "c1sha",
          timestamp: "2026-05-01T12:00:00Z",
          author: { name: "Alice", email: "alice@example.com", username: "alice" },
          added: ["src/a.ts"],
          removed: [],
          modified: [],
        },
        {
          id: "c2sha",
          timestamp: "2026-05-01T12:05:00Z",
          author: { name: "Alice", email: "alice@example.com", username: "alice" },
          added: [],
          removed: [],
          modified: ["src/b.ts"],
        },
      ],
      head_commit: null,
      repository: { id: 555, name: "api-service", full_name: "acme/api-service" },
    });

    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": sign(payload) },
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "process-push-event",
      expect.objectContaining({
        orgId: "org-1",
        repoId: "repo-1",
        ref: "refs/heads/main",
        beforeSha: "before123",
        afterSha: "c2sha",
      }),
    );
    const enqueuedPayload = mockQueueAdd.mock.calls.find(
      (c) => c[0] === "process-push-event",
    )![1] as { commits: Array<{ sha: string; parentSha: string | null; authorLogin: string | null; addedPaths: string[]; removedPaths: string[]; modifiedPaths: string[] }> };
    expect(enqueuedPayload.commits).toHaveLength(2);
    expect(enqueuedPayload.commits[0]).toMatchObject({
      sha: "c1sha",
      parentSha: "before123",
      authorLogin: "alice",
      addedPaths: ["src/a.ts"],
    });
    expect(enqueuedPayload.commits[1]).toMatchObject({
      sha: "c2sha",
      parentSha: "c1sha",
      authorLogin: "alice",
      modifiedPaths: ["src/b.ts"],
    });
    await app.close();
  });

  // P2.8 — parseCommitKind wiring at the route boundary.
  it("parses conventional-commit kinds from each commit message and forwards to the worker (P2.8)", async () => {
    const repo = { id: "repo-1", orgId: "org-1", githubRepoId: BigInt(555) };
    mockPrisma.repository.findFirst.mockResolvedValue(repo);

    const payload = JSON.stringify({
      ref: "refs/heads/main",
      before: "before123",
      after: "c3sha",
      created: false,
      deleted: false,
      commits: [
        {
          id: "c1sha",
          message: "feat(api): add login endpoint",
          timestamp: "2026-05-01T12:00:00Z",
          author: { name: "Alice", username: "alice" },
          added: ["src/login.ts"], removed: [], modified: [],
        },
        {
          id: "c2sha",
          message: "refactor: split handler\n\nLong body that must be ignored",
          timestamp: "2026-05-01T12:01:00Z",
          author: { name: "Alice", username: "alice" },
          added: [], removed: [], modified: ["src/handler.ts"],
        },
        {
          id: "c3sha",
          message: "WIP unparseable headline",
          timestamp: "2026-05-01T12:02:00Z",
          author: { name: "Alice", username: "alice" },
          added: [], removed: [], modified: ["src/scratch.ts"],
        },
      ],
      head_commit: null,
      repository: { id: 555, name: "api-service", full_name: "acme/api-service" },
    });

    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": sign(payload) },
      payload,
    });

    expect(res.statusCode).toBe(200);
    const enqueued = mockQueueAdd.mock.calls.find((c) => c[0] === "process-push-event")![1] as {
      commits: Array<{ sha: string; commitKind: string | null }>;
    };
    expect(enqueued.commits.map((c) => ({ sha: c.sha, commitKind: c.commitKind }))).toEqual([
      { sha: "c1sha", commitKind: "feat" },
      { sha: "c2sha", commitKind: "refactor" },
      { sha: "c3sha", commitKind: null },
    ]);
    // Trust note: the full commit message is NOT forwarded — the route
    // trims it to the parsed kind only. Spot-check that the body of c2
    // ("Long body that must be ignored") doesn't show up anywhere.
    const enqueuedJson = JSON.stringify(enqueued);
    expect(enqueuedJson).not.toContain("Long body");
    expect(enqueuedJson).not.toContain("ignored");
    await app.close();
  });

  it("treats all-zeros `before` as null parentSha (branch creation)", async () => {
    const repo = { id: "repo-1", orgId: "org-1", githubRepoId: BigInt(555) };
    mockPrisma.repository.findFirst.mockResolvedValue(repo);

    const payload = JSON.stringify({
      ref: "refs/heads/feature-x",
      before: "0000000000000000000000000000000000000000",
      after: "newsha",
      created: false,
      deleted: false,
      commits: [
        {
          id: "newsha",
          timestamp: "2026-05-01T12:00:00Z",
          author: { name: "Alice", username: "alice" },
          added: [],
          removed: [],
          modified: [],
        },
      ],
      head_commit: null,
      repository: { id: 555, name: "api-service", full_name: "acme/api-service" },
    });

    const app = await buildTestServer();
    await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": sign(payload) },
      payload,
    });

    const call = mockQueueAdd.mock.calls.find((c) => c[0] === "process-push-event")!;
    expect(call[1]).toMatchObject({ beforeSha: null });
    expect((call[1] as { commits: Array<{ parentSha: string | null }> }).commits[0]!.parentSha).toBeNull();
    await app.close();
  });

  it("preserves null authorLogin when commit author isn't linked to a GitHub account", async () => {
    const repo = { id: "repo-1", orgId: "org-1", githubRepoId: BigInt(555) };
    mockPrisma.repository.findFirst.mockResolvedValue(repo);

    const payload = JSON.stringify({
      ref: "refs/heads/main",
      before: "before",
      after: "after",
      commits: [
        {
          id: "after",
          timestamp: "2026-05-01T12:00:00Z",
          author: { name: "External Bot", email: "bot@example.com" },
          added: [],
          removed: [],
          modified: [],
        },
      ],
      head_commit: null,
      repository: { id: 555, name: "api", full_name: "acme/api" },
    });

    const app = await buildTestServer();
    await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": sign(payload) },
      payload,
    });

    const call = mockQueueAdd.mock.calls.find((c) => c[0] === "process-push-event")!;
    expect((call[1] as { commits: Array<{ authorLogin: string | null }> }).commits[0]!.authorLogin).toBeNull();
    await app.close();
  });

  it("ignores push for unknown repo (no enqueue)", async () => {
    mockPrisma.repository.findFirst.mockResolvedValue(null);

    const payload = JSON.stringify({
      ref: "refs/heads/main",
      before: "x",
      after: "y",
      commits: [
        { id: "y", timestamp: "2026-05-01T12:00:00Z", author: { username: "a" }, added: [], removed: [], modified: [] },
      ],
      head_commit: null,
      repository: { id: 9999, name: "unknown", full_name: "unknown/repo" },
    });

    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": sign(payload) },
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("ignores push events with zero commits (tag pushes, branch ops)", async () => {
    const payload = JSON.stringify({
      ref: "refs/tags/v1.0.0",
      before: "x",
      after: "y",
      created: true,
      deleted: false,
      commits: [],
      head_commit: null,
      repository: { id: 555, name: "api", full_name: "acme/api" },
    });

    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: { "content-type": "application/json", "x-github-event": "push", "x-hub-signature-256": sign(payload) },
      payload,
    });

    expect(res.statusCode).toBe(200);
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

// ─── Setup Callback (P1.1a regression) ──────────────────────────────────────

const MANIFEST_PAYLOAD = {
  id: 12345,
  name: "antatlas-test-app",
  slug: "antatlas-test-app",
  client_id: "Iv1.abcdef0123456789",
  client_secret: "very-secret-client-secret-do-not-leak",
  webhook_secret: "very-secret-webhook-secret-do-not-leak",
  pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBALkBgL\n-----END RSA PRIVATE KEY-----\n",
};

describe("GET /api/v1/github/setup-callback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFsWriteFile.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns 400 when code is missing and does not call GitHub", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/github/setup-callback" });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "Missing code" });
    expect(fetchSpy).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 502 when GitHub manifest exchange fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("upstream rejected", { status: 422 })),
    );

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/github/setup-callback?code=bad" });

    expect(res.statusCode).toBe(502);
    expect(JSON.parse(res.body)).toEqual({ error: "GitHub exchange failed", details: "upstream rejected" });
    await app.close();
  });

  it("returns HTML with all credentials, sets Cache-Control: no-store, and includes one-time warning", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify(MANIFEST_PAYLOAD), { status: 200 })),
    );

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/github/setup-callback?code=good" });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["cache-control"]).toBe("no-store");

    // Every credential value renders into the page exactly once or more (we count by inclusion).
    expect(res.body).toContain(String(MANIFEST_PAYLOAD.id));
    expect(res.body).toContain(MANIFEST_PAYLOAD.name);
    expect(res.body).toContain(MANIFEST_PAYLOAD.client_id);
    expect(res.body).toContain(MANIFEST_PAYLOAD.client_secret);
    expect(res.body).toContain(MANIFEST_PAYLOAD.webhook_secret);
    // PEM header line preserved (textarea retains whitespace, dashes pass through unchanged)
    expect(res.body).toContain("-----BEGIN RSA PRIVATE KEY-----");

    // Env-var hints so developer pastes into correct keys
    expect(res.body).toContain("GITHUB_APP_ID");
    expect(res.body).toContain("GITHUB_APP_PRIVATE_KEY");
    expect(res.body).toContain("GITHUB_CLIENT_SECRET");
    expect(res.body).toContain("GITHUB_WEBHOOK_SECRET");

    // One-time copy warning + robots noindex (defensive)
    expect(res.body).toMatch(/Copy these credentials now/i);
    expect(res.body).toContain("noindex");

    await app.close();
  });

  it("does NOT write /tmp/github_app_credentials.json on success (P1.1a regression guard)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify(MANIFEST_PAYLOAD), { status: 200 })),
    );

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/github/setup-callback?code=good" });
    expect(res.statusCode).toBe(200);

    // Primary assertion: writeFile is never called by this handler.
    expect(mockFsWriteFile).not.toHaveBeenCalled();

    // Defensive belt-and-braces: even if some unrelated future code calls writeFile,
    // it must NOT target the leaky path or anything resembling /tmp/.
    for (const call of mockFsWriteFile.mock.calls) {
      const [path] = call as [string, ...unknown[]];
      const pathStr = typeof path === "string" ? path : String(path);
      expect(pathStr).not.toContain("github_app_credentials");
      expect(pathStr.startsWith("/tmp/")).toBe(false);
    }

    await app.close();
  });
});

// ─── Sync repos (Manage access → Sync now) ─────────────────────────────

describe("POST /api/v1/github/sync-repos — only sync newly-added repos", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupOrg();
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(MOCK_CONNECTION);
    mockPrisma.syncJob.findFirst.mockResolvedValue(null);
    mockPrisma.syncJob.create.mockResolvedValue({ id: "sj-new" });
    mockPrisma.repository.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.repository.findMany.mockResolvedValue([]);
    mockGetInstallationToken.mockResolvedValue("ghs_token");
  });

  it("queues ingestion ONLY for repos new on GitHub but not yet in our DB", async () => {
    // GitHub returns 3 repos; 2 of them already exist in our DB (existing
    // repo ids 100, 200). Only repo 300 should make it into the worker
    // payload's githubRepoIds filter.
    mockListInstallationRepos.mockResolvedValue([
      { id: 100, name: "old-a", full_name: "acme/old-a", default_branch: "main", language: "ts" },
      { id: 200, name: "old-b", full_name: "acme/old-b", default_branch: "main", language: "go" },
      { id: 300, name: "new-c", full_name: "acme/new-c", default_branch: "main", language: "py" },
    ]);
    // findMany call sequence post-fix:
    //   1) allDbRepos for stale-detection (id+githubRepoId)
    //   2) existingDbRepos for new-vs-existing partition (githubRepoId)
    //   3) final response payload (full repo shape)
    mockPrisma.repository.findMany
      .mockResolvedValueOnce([
        { id: "row-100", githubRepoId: BigInt(100) },
        { id: "row-200", githubRepoId: BigInt(200) },
      ])
      .mockResolvedValueOnce([
        { githubRepoId: BigInt(100) },
        { githubRepoId: BigInt(200) },
      ])
      .mockResolvedValueOnce([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/github/sync-repos", payload: {} });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.queued).toBe(true);
    expect(body.newRepoCount).toBe(1);
    // No stale repos when everything in DB is still accessible on GitHub.
    expect(body.staleRepoIds).toEqual([]);

    const enqueued = mockQueueAdd.mock.calls.find((c) => c[0] === "ingest-repos");
    expect(enqueued).toBeDefined();
    expect(enqueued![1]).toMatchObject({
      orgId: "org-1",
      installationId: 999,
      githubRepoIds: ["300"],
    });
    // Existing repos must NOT be in the filter — that's the whole point.
    expect((enqueued![1] as { githubRepoIds: string[] }).githubRepoIds).not.toContain("100");
    expect((enqueued![1] as { githubRepoIds: string[] }).githubRepoIds).not.toContain("200");
    await app.close();
  });

  it("returns queued:false and does NOT enqueue when no new repos were added (e.g. user only revoked access)", async () => {
    mockListInstallationRepos.mockResolvedValue([
      { id: 100, name: "old-a", full_name: "acme/old-a", default_branch: "main", language: "ts" },
    ]);
    mockPrisma.repository.findMany
      .mockResolvedValueOnce([{ id: "row-100", githubRepoId: BigInt(100) }])
      .mockResolvedValueOnce([{ githubRepoId: BigInt(100) }])
      .mockResolvedValueOnce([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/github/sync-repos", payload: {} });

    const body = JSON.parse(res.body);
    expect(body.queued).toBe(false);
    expect(body.newRepoCount).toBe(0);
    expect(body.syncJobId).toBeNull();
    expect(mockQueueAdd.mock.calls.find((c) => c[0] === "ingest-repos")).toBeUndefined();
    expect(mockPrisma.syncJob.create).not.toHaveBeenCalled();
    await app.close();
  });

  // ─── Data-loss regression (May 2026 fix) ─────────────────────────
  //
  // Pre-fix: the route always called repository.deleteMany notIn (the
  // current GitHub access set). When a user accidentally restricted
  // access via GitHub's "Manage access" UI (clicked-checkboxes vs.
  // add), the delete would wipe every previously-mapped repo. The
  // user reported "saved just the latest repo without all them
  // already was mapped" — confirmed via local DB inspection (1 repo
  // remained, the other 4 silently gone).
  //
  // Post-fix: the route never deletes. Repos that lost access are
  // returned as staleRepoIds so the dashboard can surface a banner
  // (or a separate explicit "reconcile" action), but no destructive
  // write happens here.

  it("does NOT auto-delete repos when GitHub access shrinks (data-loss regression guard)", async () => {
    // The catastrophe scenario: DB has 5 repos, GitHub now grants
    // access to only 1 (the user added a new repo and inadvertently
    // deselected the others on GitHub's UI).
    mockListInstallationRepos.mockResolvedValue([
      { id: 999, name: "new", full_name: "acme/new", default_branch: "main", language: "ts" },
    ]);
    mockPrisma.repository.findMany
      .mockResolvedValueOnce([
        { id: "row-100", githubRepoId: BigInt(100) },
        { id: "row-200", githubRepoId: BigInt(200) },
        { id: "row-300", githubRepoId: BigInt(300) },
        { id: "row-400", githubRepoId: BigInt(400) },
        { id: "row-500", githubRepoId: BigInt(500) },
      ])
      .mockResolvedValueOnce([])           // existingDbRepos for the new id 999 → none
      .mockResolvedValueOnce([             // final response — pretend all 5 still in DB
        { id: "row-100", name: "a", fullName: "acme/a", language: "ts", fileCount: 0, lastSyncedAt: null },
        { id: "row-200", name: "b", fullName: "acme/b", language: "ts", fileCount: 0, lastSyncedAt: null },
        { id: "row-300", name: "c", fullName: "acme/c", language: "ts", fileCount: 0, lastSyncedAt: null },
        { id: "row-400", name: "d", fullName: "acme/d", language: "ts", fileCount: 0, lastSyncedAt: null },
        { id: "row-500", name: "e", fullName: "acme/e", language: "ts", fileCount: 0, lastSyncedAt: null },
      ]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/github/sync-repos", payload: {} });

    expect(res.statusCode).toBe(200);
    // CRITICAL: no destructive write.
    expect(mockPrisma.repository.deleteMany).not.toHaveBeenCalled();

    const body = JSON.parse(res.body);
    // The 5 repos that lost access surface as staleRepoIds so the UI
    // can show a "review repos that lost access" banner — opt-in
    // cleanup, never automatic.
    expect(body.staleRepoIds).toEqual(
      expect.arrayContaining(["row-100", "row-200", "row-300", "row-400", "row-500"]),
    );
    expect(body.staleRepoIds).toHaveLength(5);
    await app.close();
  });

  it("staleRepoIds is empty when every DB repo is still accessible on GitHub", async () => {
    mockListInstallationRepos.mockResolvedValue([
      { id: 100, name: "a", full_name: "acme/a", default_branch: "main", language: "ts" },
      { id: 200, name: "b", full_name: "acme/b", default_branch: "main", language: "ts" },
    ]);
    mockPrisma.repository.findMany
      .mockResolvedValueOnce([
        { id: "row-100", githubRepoId: BigInt(100) },
        { id: "row-200", githubRepoId: BigInt(200) },
      ])
      .mockResolvedValueOnce([
        { githubRepoId: BigInt(100) },
        { githubRepoId: BigInt(200) },
      ])
      .mockResolvedValueOnce([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/github/sync-repos", payload: {} });
    const body = JSON.parse(res.body);
    expect(body.staleRepoIds).toEqual([]);
    expect(mockPrisma.repository.deleteMany).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 409 when an org-wide sync is already active (existing duplicate guard)", async () => {
    mockPrisma.syncJob.findFirst.mockResolvedValue({ id: "in-flight" });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "POST", url: "/api/v1/github/sync-repos", payload: {} });
    expect(res.statusCode).toBe(409);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockListInstallationRepos).not.toHaveBeenCalled();
    await app.close();
  });
});
