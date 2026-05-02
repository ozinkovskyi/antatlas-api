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

// ─── P2.2 Webhook receiver ───────────────────────────────────────────────

describe("POST /api/v1/webhooks/confluence", () => {
  const SECRET = "test-confluence-webhook-secret"; // matches setup.ts
  const ORG_ID = "org-1";

  function sign(body: string): string {
    // Re-derive — keeps the test contract honest if the route ever changes
    // header name or hash algorithm, the test will catch it.
    const { createHmac } = require("node:crypto");
    return "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue({ id: "cf-conn-1" });
  });

  it("returns 401 on missing signature", async () => {
    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ event: "page_updated", page: { id: "1" } }),
    });
    expect(res.statusCode).toBe(401);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 401 on bad signature", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "page_updated", page: { id: "1" } });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": "sha256=deadbeef" },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 400 when orgId is missing", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "page_updated", page: { id: "1" } });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toContain("orgId");
    await app.close();
  });

  it("returns 200 and drops events for orgs without a Confluence connection", async () => {
    mockPrisma.confluenceConnection.findUnique.mockResolvedValue(null);
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "page_updated", page: { id: "1" } });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ received: true, dropped: "no_connection" });
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("drops unknown event types without enqueuing a job", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "comment_created", page: { id: "1" } });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ received: true, dropped: "unknown_event" });
    expect(mockQueueAdd).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 400 when page.id is missing", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "page_updated", page: {} });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("enqueues a trimmed PROCESS_CONFLUENCE_PAGE_EVENT job for a valid page_updated event", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({
      event: "page_updated",
      timestamp: 1735689600000,
      page: { id: "12345", spaceKey: "ENG" },
      userAccountId: "5b10ac...",  // intentionally noise — must NOT reach the worker payload
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ received: true });
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    expect(mockQueueAdd).toHaveBeenCalledWith("process-confluence-page-event", {
      orgId: ORG_ID,
      confluencePageId: "12345",
      eventType: "page_updated",
      occurredAt: 1735689600000,
    });
    await app.close();
  });

  it("normalizes a numeric page.id to a string and defaults occurredAt when missing", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({ event: "page_created", page: { id: 67890 } });
    const before = Date.now();
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
      headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    const enqueued = mockQueueAdd.mock.calls[0]![1] as {
      orgId: string;
      confluencePageId: string;
      eventType: string;
      occurredAt: number;
    };
    expect(enqueued.confluencePageId).toBe("67890");
    expect(enqueued.eventType).toBe("page_created");
    expect(enqueued.occurredAt).toBeGreaterThanOrEqual(before);
    await app.close();
  });

  it("accepts removal events (page_removed, page_archived, page_trashed) and forwards them", async () => {
    const app = await buildTestServer();
    for (const eventType of ["page_removed", "page_archived", "page_trashed"]) {
      mockQueueAdd.mockClear();
      const body = JSON.stringify({ event: eventType, page: { id: "1" }, timestamp: 1 });
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/webhooks/confluence?orgId=${ORG_ID}`,
        headers: { "content-type": "application/json", "x-hub-signature": sign(body) },
        payload: body,
      });
      expect(res.statusCode).toBe(200);
      expect(mockQueueAdd).toHaveBeenCalledWith(
        "process-confluence-page-event",
        expect.objectContaining({ eventType }),
      );
    }
    await app.close();
  });
});
