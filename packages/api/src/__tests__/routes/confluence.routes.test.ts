import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), create: vi.fn() },
  confluenceConnection: { findFirst: vi.fn(), findUnique: vi.fn(), upsert: vi.fn() },
  // stubs for other routes
  repository: { findMany: vi.fn(), findFirst: vi.fn() },
  gitHubConnection: { findFirst: vi.fn(), upsert: vi.fn(), findUnique: vi.fn() },
  freshnessScore: { groupBy: vi.fn(), findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
  confluencePage: { findMany: vi.fn() },
  file: { findMany: vi.fn() },
  serviceNode: { findMany: vi.fn(), findFirst: vi.fn() },
  serviceEdge: { findMany: vi.fn() },
  trailEvent: { findMany: vi.fn(), findFirst: vi.fn() },
  slackConnection: { upsert: vi.fn(), findFirst: vi.fn() },
  champion: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "job-1" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: mockQueueAdd, close: vi.fn() })),
}));

const redisMock = vi.hoisted(() => ({
  setex: vi.fn().mockResolvedValue("OK"),
  get: vi.fn(),
  del: vi.fn().mockResolvedValue(1),
  set: vi.fn(),
  quit: vi.fn(),
}));
vi.mock("ioredis", () => ({
  default: vi.fn(() => redisMock),
  Redis: vi.fn(() => redisMock),
}));

// Mock confluence service functions that make external HTTP calls
vi.mock("../../services/confluence.service.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../services/confluence.service.js")>();
  return {
    ...real,
    exchangeCodeForTokens: vi.fn(),
    getCloudId: vi.fn(),
  };
});

import { buildTestServer } from "../helpers/testServer.js";
import { exchangeCodeForTokens, getCloudId } from "../../services/confluence.service.js";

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
  id: "cf-conn-1",
  orgId: "org-1",
  cloudId: "cloud-abc",
  siteUrl: "https://acme.atlassian.net",
  lastSyncedAt: new Date("2026-03-01T00:00:00Z"),
  createdAt: new Date(),
  updatedAt: new Date(),
};

function setupOrg() {
  mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
}

// ─── Auth URL ────────────────────────────────────────────────────────────────

describe("GET /api/v1/confluence/auth-url", () => {
  beforeEach(() => { vi.clearAllMocks(); setupOrg(); });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/auth-url" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns an Atlassian OAuth URL and stores state in Redis", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/auth-url" });

    expect(res.statusCode).toBe(200);
    const { url } = JSON.parse(res.body);
    expect(url).toContain("auth.atlassian.com/authorize");
    expect(url).toContain("client_id=confluence_client_id");
    expect(redisMock.setex).toHaveBeenCalledWith(
      expect.stringContaining("confluence_state:"),
      600,
      "org-1",
    );
    await app.close();
  });
});

// ─── Status ──────────────────────────────────────────────────────────────────

describe("GET /api/v1/confluence/status", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns connected: false when no org exists", async () => {
    mockPrisma.organization.findFirst.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).connected).toBe(false);
    await app.close();
  });

  it("returns connected: false when no Confluence connection", async () => {
    setupOrg();
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).connected).toBe(false);
    await app.close();
  });

  it("returns connected: true with siteUrl and lastSyncedAt", async () => {
    setupOrg();
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(MOCK_CONNECTION);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/status" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.connected).toBe(true);
    expect(body.siteUrl).toBe("https://acme.atlassian.net");
    expect(body.lastSyncedAt).toBeDefined();
    await app.close();
  });
});

// ─── Callback ────────────────────────────────────────────────────────────────

describe("GET /api/v1/confluence/callback", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("returns 400 when code is missing", async () => {
    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/callback?state=abc" });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("returns 400 when state is missing", async () => {
    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/confluence/callback?code=abc" });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("returns 400 when state is invalid/expired", async () => {
    redisMock.get.mockResolvedValue(null); // state not found in Redis

    const app = await buildTestServer();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/confluence/callback?code=auth-code&state=expired-state",
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("redirects to error URL when user denies OAuth", async () => {
    const app = await buildTestServer();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/confluence/callback?error=access_denied",
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("confluence_error=access_denied");
    await app.close();
  });

  it("exchanges code, stores connection, queues ingestion, redirects on success", async () => {
    redisMock.get.mockResolvedValue("org-1");
    vi.mocked(exchangeCodeForTokens).mockResolvedValue({
      access_token: "access-abc",
      refresh_token: "refresh-xyz",
      expires_in: 3600,
      scope: "read:space:confluence read:page:confluence",
    });
    vi.mocked(getCloudId).mockResolvedValue({
      id: "cloud-abc",
      url: "https://acme.atlassian.net",
      name: "Acme",
    });
    // Fresh connect (no existing row) → onboarding redirect uses confluence_connected=true
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);
    mockPrisma.confluenceConnection.upsert.mockResolvedValue(MOCK_CONNECTION);

    const app = await buildTestServer();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/confluence/callback?code=auth-code&state=valid-state",
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("confluence_connected=true");
    expect(mockPrisma.confluenceConnection.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1" },
        create: expect.objectContaining({ cloudId: "cloud-abc", siteUrl: "https://acme.atlassian.net" }),
      }),
    );
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "ingest-confluence",
      expect.objectContaining({ orgId: "org-1" }),
    );
    await app.close();
  });

  it("redirects to error URL when token exchange fails", async () => {
    redisMock.get.mockResolvedValue("org-1");
    vi.mocked(exchangeCodeForTokens).mockRejectedValue(new Error("token exchange failed"));

    const app = await buildTestServer();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/confluence/callback?code=bad-code&state=valid-state",
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("confluence_error=callback_failed");
    await app.close();
  });
});
