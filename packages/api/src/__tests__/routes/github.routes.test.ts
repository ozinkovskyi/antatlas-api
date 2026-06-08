import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";

const mockFsWriteFile = vi.hoisted(() => vi.fn());
vi.mock("fs/promises", () => ({
  default: { writeFile: mockFsWriteFile },
  writeFile: mockFsWriteFile,
}));

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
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
// S5 — `/api/v1/github/last-sync` introspects BullMQ to derive the
// `analyzing` flag. Tests need to drive different counts per case;
// default is "all queues idle" so unrelated tests are unaffected.
const mockGetJobCounts = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ active: 0, waiting: 0 }),
);
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({
    add: mockQueueAdd,
    close: vi.fn(),
    getJobCounts: mockGetJobCounts,
  })),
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
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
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
    mockPrisma.organization.findMany.mockResolvedValue([]);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/status" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).connected).toBe(false);
    await app.close();
  });

  it("returns connected: false when no GitHub connection", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/status" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).connected).toBe(false);
    await app.close();
  });

  it("returns connected: true with accountLogin", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(MOCK_CONNECTION);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/status" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.connected).toBe(true);
    expect(body.accountLogin).toBe("acme");
    await app.close();
  });

  // Sprint item 4 — multi-org: GitHub status must resolve the Clerk-active
  // org via `resolveOrg`, not "first org owned by this Clerk user". A user
  // with two orgs (one with GH connected, one without) would otherwise see
  // the wrong connection status when switching orgs.
  it("multi-org: resolves by Clerk-active orgId, not 'first org owned by user'", async () => {
    const CLERK_ORG_B = "clerk_org_B";
    const ORG_B = { ...MOCK_ORG, id: "org-B", name: "Beta Corp", clerkOrgId: CLERK_ORG_B };
    const CONNECTION_B = { ...MOCK_CONNECTION, orgId: "org-B", accountLogin: "beta-corp" };
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    mockPrisma.organization.findUnique.mockResolvedValue(ORG_B);
    mockPrisma.organization.findFirst.mockResolvedValue({ ...ORG_B, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] });
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(CONNECTION_B);

    const app = await buildTestServer({
      getUserId: () => MOCK_USER_ID,
      getClerkOrgId: () => CLERK_ORG_B,
    });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/status" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.connected).toBe(true);
    expect(body.accountLogin).toBe("beta-corp");
    // Hard guarantee: the multi-org listing path (findMany) was not used.
    expect(mockPrisma.organization.findMany).not.toHaveBeenCalled();
    // A3 — resolver now uses findFirst with a relation filter that requires
    // an active OrganizationMember row. Verify the right clerkOrgId was
    // queried so we know switching orgs really picks the right tenant.
    expect(mockPrisma.organization.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ clerkOrgId: CLERK_ORG_B }),
      }),
    );
    expect(mockPrisma.gitHubConnection.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: "org-B" } }),
    );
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
    mockPrisma.organization.findMany.mockResolvedValue([]);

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

  // Sprint item 4 — multi-org: this endpoint sits behind `orgContext`, so it
  // must resolve the Clerk-active org via `findUnique({clerkOrgId})`. The
  // GitHubConnection lookup must use THAT org's id, not the wrong one.
  it("multi-org: uses Clerk-active org's GitHub connection, not 'first org owned by user'", async () => {
    const CLERK_ORG_B = "clerk_org_B";
    const ORG_B = { ...MOCK_ORG, id: "org-B", clerkOrgId: CLERK_ORG_B };
    const CONNECTION_B = { ...MOCK_CONNECTION, orgId: "org-B", installationId: BigInt(42) };
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]); // would be wrong
    mockPrisma.organization.findUnique.mockResolvedValue(ORG_B);
    mockPrisma.organization.findFirst.mockResolvedValue({ ...ORG_B, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] });
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(CONNECTION_B);

    const app = await buildTestServer({
      getUserId: () => MOCK_USER_ID,
      getClerkOrgId: () => CLERK_ORG_B,
    });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/manage-url" });

    expect(res.statusCode).toBe(200);
    const { url } = JSON.parse(res.body);
    // installationId comes from CONNECTION_B (42), not MOCK_CONNECTION (999).
    expect(url).toContain("github.com/settings/installations/42");
    expect(mockPrisma.organization.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.gitHubConnection.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: "org-B" } }),
    );
    await app.close();
  });

  it("multi-org: returns 404 when active Clerk org has no local mapping (NO silent fallback to another org)", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]); // would leak wrong org
    mockPrisma.organization.findUnique.mockResolvedValue(null);
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({
      getUserId: () => MOCK_USER_ID,
      getClerkOrgId: () => "clerk_org_unmapped",
    });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/manage-url" });

    expect(res.statusCode).toBe(404);
    expect(mockPrisma.organization.findMany).not.toHaveBeenCalled();
    // Must NOT have hit the GitHub connection of any other org.
    expect(mockPrisma.gitHubConnection.findUnique).not.toHaveBeenCalled();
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
      expect.objectContaining({ jobId: "ingestRepos:org-1" }),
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

  // A4 — split attribution. The CREATE path captures both
  // `originallyConnectedByClerkUserId` and `lastRefreshedByClerkUserId`
  // (first OAuth is by definition both). The UPDATE path moves only
  // `lastRefreshed*` — preserving the original connector so the
  // at-risk-on-departure signal survives a reconnect by a different user.
  it("attributes original + last-refresh on create, last-refresh only on update", async () => {
    mockPrisma.gitHubConnection.upsert.mockResolvedValue(MOCK_CONNECTION);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "POST",
      url: "/api/v1/github/callback",
      payload: { installationId: 999, accountLogin: "acme", accountType: "Organization" },
    });

    const upsertCall = mockPrisma.gitHubConnection.upsert.mock.calls[0][0];
    expect(upsertCall.create.originallyConnectedByClerkUserId).toBe(MOCK_USER_ID);
    expect(upsertCall.create.lastRefreshedByClerkUserId).toBe(MOCK_USER_ID);
    expect(upsertCall.create.lastTokenRefreshAt).toBeInstanceOf(Date);
    // Update path: NO originallyConnectedByClerkUserId — that's the whole point.
    expect(upsertCall.update.originallyConnectedByClerkUserId).toBeUndefined();
    expect(upsertCall.update.lastRefreshedByClerkUserId).toBe(MOCK_USER_ID);
    expect(upsertCall.update.lastTokenRefreshAt).toBeInstanceOf(Date);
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

  // J1 — diagnostic log fires BEFORE the signature check, so failed
  // deliveries (most-likely signature drift) surface in the logs.
  // Without this, the whole pitch loop silently degrades to nightly
  // sync and operators have no signal to debug from.
  it("J1 — logs 'github.webhook.received' even when signature is invalid", async () => {
    const app = await buildTestServer();
    const infoSpy = vi.spyOn(app.log, "info").mockImplementation(() => undefined);
    try {
      await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-github-delivery": "delivery-abc",
          "x-hub-signature-256": "sha256=intentionally-bad",
        },
        payload: '{"action":"ignored"}',
      });
      const diagnostic = infoSpy.mock.calls.find(
        (c) => c[1] === "github.webhook.received",
      );
      expect(diagnostic, "expected one github.webhook.received log line").toBeTruthy();
      const fields = diagnostic![0] as Record<string, unknown>;
      expect(fields.eventType).toBe("push");
      expect(fields.deliveryId).toBe("delivery-abc");
      expect(fields.hasSignature).toBe(true);
      expect(fields.signatureValid).toBe(false);
      expect(typeof fields.bodyBytes).toBe("number");
    } finally {
      infoSpy.mockRestore();
      await app.close();
    }
  });

  // J1 trust verify: the diagnostic log MUST NOT include the raw body or
  // any body-derived field. Bytes-count is metadata; the body itself
  // would re-introduce source content into structured logs. This test
  // asserts no log field contains the body's marker string.
  it("J1 — diagnostic log NEVER includes the raw body bytes", async () => {
    const app = await buildTestServer();
    const infoSpy = vi.spyOn(app.log, "info").mockImplementation(() => undefined);
    const secret = "ULTRA_SECRET_BODY_MARKER_42";
    try {
      await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-hub-signature-256": "sha256=bad",
        },
        payload: JSON.stringify({ secret }),
      });
      // Scan every logged object for the secret marker.
      for (const call of infoSpy.mock.calls) {
        const obj = call[0];
        if (obj && typeof obj === "object") {
          for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
            if (typeof value === "string") {
              expect(value, `log field "${key}" leaked body content`).not.toContain(secret);
            }
          }
        }
      }
    } finally {
      infoSpy.mockRestore();
      await app.close();
    }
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
      expect.objectContaining({ jobId: expect.stringMatching(/^pr:/) }),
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
      expect.objectContaining({ jobId: expect.stringMatching(/^push:/) }),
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
    // Trust note: the body of c2 ("Long body that must be ignored") must
    // never appear in the enqueued payload. S1.1 forwards the trimmed
    // headline (≤200 chars) only, not the body.
    const enqueuedJson = JSON.stringify(enqueued);
    expect(enqueuedJson).not.toContain("Long body");
    expect(enqueuedJson).not.toContain("ignored");
    await app.close();
  });

  // P2.2 (2026-05-14) — the parseCommitKind heuristic rescues commits
  // whose headlines aren't conventional but whose filesChanged are
  // unambiguous. This test pins the route-boundary wiring: the webhook
  // must union added+removed+modified into a single paths list before
  // calling parseCommitKind, and the inferred kind must land in the
  // enqueued job payload.
  it("infers commitKind from filesChanged when the headline is non-conventional (P2.2)", async () => {
    const repo = { id: "repo-1", orgId: "org-1", githubRepoId: BigInt(555) };
    mockPrisma.repository.findFirst.mockResolvedValue(repo);

    const payload = JSON.stringify({
      ref: "refs/heads/main",
      before: "before",
      after: "c4sha",
      commits: [
        // Non-conventional headline, ALL-markdown files → "docs".
        {
          id: "c1sha",
          message: "Update README and changelog",
          timestamp: "2026-05-01T12:00:00Z",
          author: { name: "Alice", username: "alice" },
          added: ["docs/intro.md"], removed: [], modified: ["README.md"],
        },
        // Non-conventional headline, ALL-test files → "test". The
        // union spans added (Go test) + modified (TS test).
        {
          id: "c2sha",
          message: "WIP test coverage",
          timestamp: "2026-05-01T12:01:00Z",
          author: { name: "Alice", username: "alice" },
          added: ["pkg/auth_test.go"], removed: [], modified: ["src/handler.test.ts"],
        },
        // Non-conventional headline, ALL-lockfile files → "chore".
        {
          id: "c3sha",
          message: "bump deps",
          timestamp: "2026-05-01T12:02:00Z",
          author: { name: "Alice", username: "alice" },
          added: [], removed: [], modified: ["package.json", "pnpm-lock.yaml"],
        },
        // Non-conventional headline, ALL-workflow files → "ci".
        {
          id: "c4sha",
          message: "rebuild matrix",
          timestamp: "2026-05-01T12:03:00Z",
          author: { name: "Alice", username: "alice" },
          added: [], removed: [], modified: [".github/workflows/test.yml"],
        },
        // Non-conventional headline + MIXED files → null (no signal).
        // Pins that the route doesn't accidentally fall back to a wrong kind.
        {
          id: "c5sha",
          message: "wip",
          timestamp: "2026-05-01T12:04:00Z",
          author: { name: "Alice", username: "alice" },
          added: ["README.md"], removed: [], modified: ["src/handler.ts"],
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
      { sha: "c1sha", commitKind: "docs" },
      { sha: "c2sha", commitKind: "test" },
      { sha: "c3sha", commitKind: "chore" },
      { sha: "c4sha", commitKind: "ci" },
      { sha: "c5sha", commitKind: null },
    ]);
    await app.close();
  });

  // S1.1 — the trimmed commit headline is forwarded alongside commitKind
  // so the freshness LLM summary has real intent instead of "(see GitHub
  // for message)". Body is still dropped.
  it("forwards trimmed commitHeadline (≤200 chars, first line only) to the worker (S1.1)", async () => {
    const repo = { id: "repo-1", orgId: "org-1", githubRepoId: BigInt(555) };
    mockPrisma.repository.findFirst.mockResolvedValue(repo);

    const longHeadline = "fix: " + "x".repeat(300);          // 305 chars total
    const payload = JSON.stringify({
      ref: "refs/heads/main",
      before: "before",
      after: "c3sha",
      commits: [
        {
          id: "c1sha",
          message: "feat: add /widgets endpoint\n\nBody that must be dropped",
          timestamp: "2026-05-01T12:00:00Z",
          author: { name: "Alice", username: "alice" },
          added: ["src/a.ts"], removed: [], modified: [],
        },
        {
          id: "c2sha",
          // missing `message` — must produce null headline
          timestamp: "2026-05-01T12:01:00Z",
          author: { name: "Alice", username: "alice" },
          added: [], removed: [], modified: ["src/b.ts"],
        },
        {
          id: "c3sha",
          message: longHeadline,
          timestamp: "2026-05-01T12:02:00Z",
          author: { name: "Alice", username: "alice" },
          added: [], removed: [], modified: ["src/c.ts"],
        },
      ],
      head_commit: null,
      repository: { id: 555, name: "api-service", full_name: "acme/api-service" },
    });

    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-github-event": "push",
        "x-hub-signature-256": sign(payload),
      },
      payload,
    });

    expect(res.statusCode).toBe(200);
    const enqueued = mockQueueAdd.mock.calls.find((c) => c[0] === "process-push-event")![1] as {
      commits: Array<{ sha: string; commitHeadline: string | null }>;
    };
    expect(
      enqueued.commits.map((c) => ({ sha: c.sha, headline: c.commitHeadline })),
    ).toEqual([
      { sha: "c1sha", headline: "feat: add /widgets endpoint" },
      { sha: "c2sha", headline: null },
      { sha: "c3sha", headline: longHeadline.slice(0, 200) },
    ]);
    // Body never leaks.
    const enqueuedJson = JSON.stringify(enqueued);
    expect(enqueuedJson).not.toContain("Body that must be dropped");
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
      expect.objectContaining({ jobId: "ingestRepos:org-1" }),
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

  // Sprint item 4 — sync-repos sits behind `orgContext`. A multi-org user
  // switched to Clerk org B must trigger ingestion for org B's installation,
  // not for the first-org-they-created. This is the tightest case because
  // sync-repos has the most downstream effects (creates SyncJob, enqueues
  // worker job with `orgId` payload — a wrong orgId would silently scribble
  // someone else's repos).
  it("multi-org: scopes every Prisma write + queue payload to the Clerk-active org", async () => {
    const CLERK_ORG_B = "clerk_org_B";
    const ORG_B = { ...MOCK_ORG, id: "org-B", clerkOrgId: CLERK_ORG_B };
    const CONNECTION_B = { ...MOCK_CONNECTION, orgId: "org-B", installationId: BigInt(42) };
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]); // would be WRONG
    mockPrisma.organization.findUnique.mockResolvedValue(ORG_B);
    mockPrisma.organization.findFirst.mockResolvedValue({ ...ORG_B, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] });
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(CONNECTION_B);
    mockPrisma.syncJob.findFirst.mockResolvedValue(null);
    mockPrisma.syncJob.create.mockResolvedValue({ id: "sj-B" });
    mockListInstallationRepos.mockResolvedValue([
      { id: 777, name: "n", full_name: "beta/n", default_branch: "main", language: "rs" },
    ]);
    mockPrisma.repository.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mockGetInstallationToken.mockResolvedValue("ghs_token_B");

    const app = await buildTestServer({
      getUserId: () => MOCK_USER_ID,
      getClerkOrgId: () => CLERK_ORG_B,
    });
    const res = await app.inject({ method: "POST", url: "/api/v1/github/sync-repos", payload: {} });

    expect(res.statusCode).toBe(200);
    // Every DB read+write tied to the run must carry org-B's id, not org-A's.
    expect(mockPrisma.organization.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.gitHubConnection.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: "org-B" } }),
    );
    expect(mockPrisma.syncJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orgId: "org-B" }) }),
    );
    expect(mockPrisma.syncJob.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ orgId: "org-B", scope: "org" }) }),
    );
    // The worker payload must carry org-B's orgId (cross-tenant data corruption
    // would happen if it carried "org-1" here).
    const enqueued = mockQueueAdd.mock.calls.find((c) => c[0] === "ingest-repos");
    expect(enqueued).toBeDefined();
    expect(enqueued![1]).toMatchObject({
      orgId: "org-B",
      installationId: 42,
      githubRepoIds: ["777"],
    });
    await app.close();
  });

  it("multi-org: returns 404 (NO worker enqueue, NO SyncJob row) when active Clerk org has no local mapping", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    mockPrisma.organization.findUnique.mockResolvedValue(null);
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({
      getUserId: () => MOCK_USER_ID,
      getClerkOrgId: () => "clerk_org_unmapped",
    });
    const res = await app.inject({ method: "POST", url: "/api/v1/github/sync-repos", payload: {} });

    expect(res.statusCode).toBe(404);
    // Critical: must not silently enqueue against the wrong org.
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockPrisma.syncJob.create).not.toHaveBeenCalled();
    expect(mockPrisma.gitHubConnection.findUnique).not.toHaveBeenCalled();
    await app.close();
  });
});

// ─── sync-status (behind orgContext after item 4 fix) ────────────────────────

describe("GET /api/v1/github/sync-status", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("multi-org: scopes the stale-job sweep AND the recent-jobs read to the Clerk-active org", async () => {
    const CLERK_ORG_B = "clerk_org_B";
    const ORG_B = { ...MOCK_ORG, id: "org-B", clerkOrgId: CLERK_ORG_B };
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]); // would be WRONG
    mockPrisma.organization.findUnique.mockResolvedValue(ORG_B);
    mockPrisma.organization.findFirst.mockResolvedValue({ ...ORG_B, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] });
    mockPrisma.syncJob.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.syncJob.findMany.mockResolvedValue([
      { id: "sj-B-1", scope: "org", repoId: null, status: "completed", progress: null, error: null, startedAt: new Date(), completedAt: new Date() },
    ]);

    const app = await buildTestServer({
      getUserId: () => MOCK_USER_ID,
      getClerkOrgId: () => CLERK_ORG_B,
    });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/sync-status" });

    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organization.findMany).not.toHaveBeenCalled();
    // The stale-sweep updateMany must scope by org-B. Cross-tenant impact
    // here is the worst kind: failing the wrong org's in-flight jobs.
    expect(mockPrisma.syncJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orgId: "org-B" }) }),
    );
    expect(mockPrisma.syncJob.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ orgId: "org-B" }) }),
    );
    await app.close();
  });

  it("multi-org: returns 404 (NO stale-job sweep) when active Clerk org has no local mapping", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
    mockPrisma.organization.findUnique.mockResolvedValue(null);
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({
      getUserId: () => MOCK_USER_ID,
      getClerkOrgId: () => "clerk_org_unmapped",
    });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/sync-status" });

    expect(res.statusCode).toBe(404);
    // CRITICAL: a 404 must not accidentally sweep another org's jobs first.
    expect(mockPrisma.syncJob.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.syncJob.findMany).not.toHaveBeenCalled();
    await app.close();
  });
});

// ─── /api/v1/github/last-sync — S5 analyzing flag ────────────────────────────
describe("GET /api/v1/github/last-sync — S5 analyzing flag", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupOrg();
    mockPrisma.gitHubConnection.findUnique.mockResolvedValue(MOCK_CONNECTION);
    mockPrisma.repository.findFirst.mockResolvedValue({
      lastSyncedAt: new Date("2026-05-21T17:00:00Z"),
    });
    mockPrisma.syncJob.findFirst.mockResolvedValue(null);
    // Default for this suite: every queue idle. Specific tests override.
    mockGetJobCounts.mockResolvedValue({ active: 0, waiting: 0 });
  });

  it("returns analyzing: false when no syncJob is active AND all queues idle", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/last-sync" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.connected).toBe(true);
    expect(body.activeJob).toBeNull();
    expect(body.analyzing).toBe(false);
    await app.close();
  });

  it("returns analyzing: true when ingest is done but a downstream queue has waiting work", async () => {
    // Simulate the post-ingest chain mid-flight. The route polls 4 queues
    // (github-ingestion, architecture-build, llm-analysis,
    // freshness-computation). Any non-zero count flips the flag.
    mockGetJobCounts
      .mockResolvedValueOnce({ active: 0, waiting: 0 }) // github-ingestion
      .mockResolvedValueOnce({ active: 0, waiting: 0 }) // architecture-build
      .mockResolvedValueOnce({ active: 0, waiting: 0 }) // llm-analysis
      .mockResolvedValueOnce({ active: 1, waiting: 0 }); // freshness-computation

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/last-sync" });

    const body = JSON.parse(res.body);
    expect(body.activeJob).toBeNull();
    expect(body.analyzing).toBe(true);
    await app.close();
  });

  it("returns analyzing: false when a syncJob IS active (regardless of queue depth)", async () => {
    // While the ingest itself is still running, the existing `activeJob`
    // chip is the user-facing signal — we don't want both indicators
    // competing for attention.
    mockPrisma.syncJob.findFirst.mockResolvedValue({
      progress: 45,
      startedAt: new Date("2026-05-21T17:30:00Z"),
    });
    mockGetJobCounts.mockResolvedValue({ active: 5, waiting: 2 });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/last-sync" });

    const body = JSON.parse(res.body);
    expect(body.activeJob).not.toBeNull();
    expect(body.activeJob.progress).toBe(45);
    expect(body.analyzing).toBe(false);
    await app.close();
  });

  it("sums active+waiting across all four post-ingest queues (any non-zero flips the flag)", async () => {
    // Verify that work in the GH ingestion queue alone (e.g. extractDeps
    // still chewing through repos) is enough to set analyzing=true.
    mockGetJobCounts
      .mockResolvedValueOnce({ active: 0, waiting: 1 }) // github-ingestion
      .mockResolvedValueOnce({ active: 0, waiting: 0 })
      .mockResolvedValueOnce({ active: 0, waiting: 0 })
      .mockResolvedValueOnce({ active: 0, waiting: 0 });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/last-sync" });

    const body = JSON.parse(res.body);
    expect(body.analyzing).toBe(true);
    await app.close();
  });

  // Win #18 — llmQueue is intentionally EXCLUDED from `analyzing`. Drafter
  // work shouldn't keep the global pill up; per-row state owns that UX.
  it("Win #18: analyzing=false when ONLY llmQueue has work (drafter running solo)", async () => {
    mockGetJobCounts
      .mockResolvedValueOnce({ active: 0, waiting: 0 }) // github-ingestion
      .mockResolvedValueOnce({ active: 0, waiting: 0 }) // architecture-build
      .mockResolvedValueOnce({ active: 1, waiting: 2 }) // llm-analysis (drafter)
      .mockResolvedValueOnce({ active: 0, waiting: 0 }); // freshness-computation

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/last-sync" });

    const body = JSON.parse(res.body);
    expect(body.analyzing).toBe(false);
    expect(body.draftsInFlight).toBe(3); // active(1) + waiting(2)
    await app.close();
  });

  it("Win #18: draftsInFlight surfaces llmQueue count even when analyzing=true", async () => {
    mockGetJobCounts
      .mockResolvedValueOnce({ active: 0, waiting: 0 }) // github-ingestion
      .mockResolvedValueOnce({ active: 0, waiting: 0 }) // architecture-build
      .mockResolvedValueOnce({ active: 1, waiting: 0 }) // llm-analysis
      .mockResolvedValueOnce({ active: 0, waiting: 1 }); // freshness-computation

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/github/last-sync" });

    const body = JSON.parse(res.body);
    expect(body.analyzing).toBe(true); // freshness has work
    expect(body.draftsInFlight).toBe(1); // separate field, unaffected
    await app.close();
  });
});
