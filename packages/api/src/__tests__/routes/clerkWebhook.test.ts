import { vi, describe, it, expect, beforeEach } from "vitest";
import { createHmac, randomBytes } from "node:crypto";

const SECRET_BYTES = randomBytes(24);
const WEBHOOK_SECRET = `whsec_${SECRET_BYTES.toString("base64")}`;

const mockConfig = vi.hoisted(() => ({
  CLERK_WEBHOOK_SECRET: "",
  CLERK_SECRET_KEY: "sk_test_x",
  CLERK_PUBLISHABLE_KEY: "pk_test_x",
  PORT: 3001,
  NODE_ENV: "test",
  API_BASE_URL: "http://localhost:3001",
  FRONTEND_URL: "http://localhost:5173",
  DATABASE_URL: "postgresql://x/y",
  REDIS_HOST: "localhost",
  REDIS_PORT: 6379,
  GITHUB_APP_ID: "1",
  GITHUB_APP_NAME: "x",
  GITHUB_APP_PRIVATE_KEY: "x",
  GITHUB_CLIENT_ID: "x",
  GITHUB_CLIENT_SECRET: "x",
  GITHUB_WEBHOOK_SECRET: "x",
  CONFLUENCE_CLIENT_ID: "x",
  CONFLUENCE_CLIENT_SECRET: "x",
  CONFLUENCE_CALLBACK_URL: "http://x",
  ANTHROPIC_API_KEY: "x",
  ENCRYPTION_KEY: "0".repeat(64),
  ENABLE_CONFLUENCE_DRAFT_WRITEBACK: false,
}));
vi.mock("../../config.js", () => ({ config: mockConfig }));

const mockPrisma = vi.hoisted(() => ({
  organization: { findUnique: vi.fn() },
  organizationMember: {
    upsert: vi.fn(),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    findUnique: vi.fn().mockResolvedValue(null),
    count: vi.fn().mockResolvedValue(0),
  },
  orgAuditEvent: { create: vi.fn() },
  // v2 — clerkWebhook wraps the membership upsert in a Serializable
  // transaction. The mock passes the same `mockPrisma` as `tx` so the
  // existing assertions on `mockPrisma.organizationMember.upsert` keep
  // working unchanged.
  $transaction: vi.fn(),
  processedWebhookEvent: {
    create: vi.fn().mockResolvedValue({ id: "pwe-1" }),
  },
  // The test server still wires every route — give them the stubs they
  // touch on import so we don't crash bootstrap. We only assert on the
  // ones above.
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
  repository: { findFirst: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
  gitHubConnection: { findFirst: vi.fn(), upsert: vi.fn(), findUnique: vi.fn() },
}));
vi.mock("@prisma/client", () => ({ PrismaClient: vi.fn(() => mockPrisma) }));

const redisMock = vi.hoisted(() => ({
  setex: vi.fn(),
  get: vi.fn(),
  del: vi.fn(),
  set: vi.fn(),
  quit: vi.fn(),
}));
vi.mock("ioredis", () => ({ default: vi.fn(() => redisMock), Redis: vi.fn(() => redisMock) }));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "j-1" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({
    add: mockQueueAdd,
    close: vi.fn(),
    getJobCounts: vi.fn().mockResolvedValue({ active: 0, waiting: 0 }),
  })),
}));

import { buildTestServer } from "../helpers/testServer.js";

function signRequest(body: string, svixId: string, ts: number) {
  const signed = `${svixId}.${ts}.${body}`;
  const sig = createHmac("sha256", SECRET_BYTES).update(signed).digest("base64");
  return `v1,${sig}`;
}

const ORG_ID = "org_clerk_xyz";
const USER_ID = "user_clerk_abc";

function makePayload(type: string) {
  return JSON.stringify({
    type,
    data: {
      id: "orgmem_1",
      organization: { id: ORG_ID },
      public_user_data: { user_id: USER_ID },
      role: "basic_member",
    },
  });
}

describe("POST /api/v1/webhooks/clerk", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.CLERK_WEBHOOK_SECRET = WEBHOOK_SECRET;
    mockPrisma.organization.findUnique.mockResolvedValue({
      id: "antatlas-org-1",
      settings: { memberCap: 5 },
    });
    mockPrisma.organizationMember.upsert.mockResolvedValue({});
    mockPrisma.organizationMember.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
    mockPrisma.organizationMember.count.mockResolvedValue(0);
    mockPrisma.orgAuditEvent.create.mockResolvedValue({});
    mockPrisma.processedWebhookEvent.create.mockResolvedValue({ id: "pwe-1" });
    mockPrisma.$transaction.mockImplementation(
      async (cb: (tx: unknown) => unknown) => cb(mockPrisma),
    );
  });

  it("returns 503 when CLERK_WEBHOOK_SECRET is not set", async () => {
    mockConfig.CLERK_WEBHOOK_SECRET = "";
    const app = await buildTestServer();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/clerk",
      headers: { "content-type": "application/json" },
      payload: makePayload("organizationMembership.created"),
    });
    expect(res.statusCode).toBe(503);
    expect(mockPrisma.organizationMember.upsert).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 401 when signature is missing or invalid (and does NOT leak the failure reason)", async () => {
    const app = await buildTestServer();
    const body = makePayload("organizationMembership.created");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/clerk",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_1",
        "svix-timestamp": String(Math.floor(Date.now() / 1000)),
        "svix-signature": "v1,deadbeef",
      },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
    // Response must NOT distinguish "bad sig" from "stale_or_skewed" / "bad_secret"
    // etc — that would be an oracle. Reason is logged server-side only.
    const parsed = JSON.parse(res.body);
    expect(parsed).toEqual({ error: "invalid_signature" });
    expect(parsed.reason).toBeUndefined();
    expect(mockPrisma.organizationMember.upsert).not.toHaveBeenCalled();
    await app.close();
  });

  it(".deleted with null public_user_data → soft-delete is skipped, route still 200s", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({
      type: "organizationMembership.deleted",
      data: {
        id: "orgmem_userless",
        organization: { id: ORG_ID },
        public_user_data: null,
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/clerk",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_userless",
        "svix-timestamp": String(ts),
        "svix-signature": signRequest(body, "msg_userless", ts),
      },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).action).toBe("delete_without_user_id");
    // No DB write was possible — we don't store clerkMembershipId yet.
    expect(mockPrisma.organizationMember.updateMany).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 401 when timestamp is outside the tolerance window", async () => {
    const app = await buildTestServer();
    const body = makePayload("organizationMembership.created");
    const skewedTs = Math.floor(Date.now() / 1000) - 60 * 60; // 1h ago
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/clerk",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_skewed",
        "svix-timestamp": String(skewedTs),
        "svix-signature": signRequest(body, "msg_skewed", skewedTs),
      },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("upserts member on organizationMembership.created with valid signature", async () => {
    const app = await buildTestServer();
    const body = makePayload("organizationMembership.created");
    const ts = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/clerk",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_create",
        "svix-timestamp": String(ts),
        "svix-signature": signRequest(body, "msg_create", ts),
      },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organizationMember.upsert).toHaveBeenCalledWith({
      where: { orgId_clerkUserId: { orgId: "antatlas-org-1", clerkUserId: USER_ID } },
      // B15 / ADR-002 — fixture has Clerk role "basic_member" → AntAtlas Viewer.
      create: { orgId: "antatlas-org-1", clerkUserId: USER_ID, role: "Viewer" },
      update: { deactivatedAt: null },
    });
    await app.close();
  });

  it("B15 — Clerk 'admin' role maps to AntAtlas Owner", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({
      type: "organizationMembership.created",
      data: {
        id: "orgmem_admin",
        organization: { id: ORG_ID },
        public_user_data: { user_id: USER_ID },
        role: "admin", // Clerk admin
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/clerk",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_admin",
        "svix-timestamp": String(ts),
        "svix-signature": signRequest(body, "msg_admin", ts),
      },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organizationMember.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ role: "Owner" }),
      }),
    );
    await app.close();
  });

  it("B15 — unknown Clerk role falls back to Viewer (defense in depth)", async () => {
    const app = await buildTestServer();
    const body = JSON.stringify({
      type: "organizationMembership.created",
      data: {
        id: "orgmem_weird",
        organization: { id: ORG_ID },
        public_user_data: { user_id: USER_ID },
        role: "some-future-clerk-role",
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/clerk",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_weird",
        "svix-timestamp": String(ts),
        "svix-signature": signRequest(body, "msg_weird", ts),
      },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organizationMember.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ role: "Viewer" }),
      }),
    );
    await app.close();
  });

  it("soft-deletes member on organizationMembership.deleted", async () => {
    const app = await buildTestServer();
    const body = makePayload("organizationMembership.deleted");
    const ts = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/clerk",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_delete",
        "svix-timestamp": String(ts),
        "svix-signature": signRequest(body, "msg_delete", ts),
      },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organizationMember.updateMany).toHaveBeenCalledWith({
      where: { orgId: "antatlas-org-1", clerkUserId: USER_ID, deactivatedAt: null },
      data: { deactivatedAt: expect.any(Date) },
    });
    expect(mockPrisma.organizationMember.upsert).not.toHaveBeenCalled();
    await app.close();
  });

  it("no-ops on organizationMembership.updated (Tier B will handle role changes)", async () => {
    const app = await buildTestServer();
    const body = makePayload("organizationMembership.updated");
    const ts = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/clerk",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_upd",
        "svix-timestamp": String(ts),
        "svix-signature": signRequest(body, "msg_upd", ts),
      },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organizationMember.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.organizationMember.updateMany).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns 200 'no_antatlas_org_for_clerk_org' if Clerk org has no AntAtlas org yet", async () => {
    mockPrisma.organization.findUnique.mockResolvedValue(null);
    const app = await buildTestServer();
    const body = makePayload("organizationMembership.created");
    const ts = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks/clerk",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_noorg",
        "svix-timestamp": String(ts),
        "svix-signature": signRequest(body, "msg_noorg", ts),
      },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).action).toBe("no_antatlas_org_for_clerk_org");
    expect(mockPrisma.organizationMember.upsert).not.toHaveBeenCalled();
    await app.close();
  });

  it("B6 dedup — redelivered svix-id is acked once; side effects fire exactly once", async () => {
    const app = await buildTestServer();
    const body = makePayload("organizationMembership.created");
    const ts = Math.floor(Date.now() / 1000);
    const sig = signRequest(body, "msg_dup", ts);
    const headers = {
      "content-type": "application/json",
      "svix-id": "msg_dup",
      "svix-timestamp": String(ts),
      "svix-signature": sig,
    };
    // First delivery: dedup insert succeeds; downstream upsert runs.
    const a = await app.inject({ method: "POST", url: "/api/v1/webhooks/clerk", headers, payload: body });
    expect(a.statusCode).toBe(200);

    // Second delivery (Clerk retry): dedup insert throws P2002; we ack
    // with 200/duplicate and DO NOT call the downstream upsert again.
    mockPrisma.processedWebhookEvent.create.mockRejectedValueOnce({ code: "P2002" });
    const b = await app.inject({ method: "POST", url: "/api/v1/webhooks/clerk", headers, payload: body });
    expect(b.statusCode).toBe(200);
    expect(JSON.parse(b.body).action).toBe("duplicate");

    // The upsert fired exactly once across the two deliveries.
    expect(mockPrisma.organizationMember.upsert).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("logs clerk.webhook.received with diagnostic fields even on invalid signature", async () => {
    const app = await buildTestServer();
    const infoSpy = vi.spyOn(app.log, "info").mockImplementation(() => undefined);
    try {
      await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/clerk",
        headers: {
          "content-type": "application/json",
          "svix-id": "msg_bad",
          "svix-timestamp": String(Math.floor(Date.now() / 1000)),
          "svix-signature": "v1,nope",
        },
        payload: '{"type":"organizationMembership.created"}',
      });
      const diag = infoSpy.mock.calls.find((c) => c[1] === "clerk.webhook.received");
      expect(diag).toBeTruthy();
      const fields = diag![0] as Record<string, unknown>;
      expect(fields.svixId).toBe("msg_bad");
      expect(fields.signatureValid).toBe(false);
    } finally {
      await app.close();
    }
  });

  // v2 — member-cap surface tests. The 6th `.created` for an org at cap
  // is rejected (200, no row, audit row), and a re-add of a soft-deleted
  // member is allowed even at cap because the active count doesn't grow.
  describe("member cap (5-seat pilot)", () => {
    async function sendCreated(svixId: string) {
      const app = await buildTestServer();
      const body = makePayload("organizationMembership.created");
      const ts = Math.floor(Date.now() / 1000);
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/clerk",
        headers: {
          "content-type": "application/json",
          "svix-id": svixId,
          "svix-timestamp": String(ts),
          "svix-signature": signRequest(body, svixId, ts),
        },
        payload: body,
      });
      await app.close();
      return res;
    }

    it("rejects 6th member at cap=5 with 200 + audit row + no upsert", async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
      mockPrisma.organizationMember.count.mockResolvedValue(5);
      const res = await sendCreated("msg_cap_6th");
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({
        received: true,
        action: "rejected_member_cap",
        memberCap: 5,
        activeCount: 5,
      });
      expect(mockPrisma.organizationMember.upsert).not.toHaveBeenCalled();
      expect(mockPrisma.orgAuditEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: "membership.rejected.cap",
            entityType: "organization_member",
            metadata: expect.objectContaining({
              clerkOrgId: ORG_ID,
              clerkUserId: USER_ID,
              memberCap: 5,
              activeCount: 5,
            }),
          }),
        }),
      );
    });

    it("allows reactivation of a soft-deleted member even at cap=5", async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: "existing-member",
        deactivatedAt: new Date(),
      });
      mockPrisma.organizationMember.count.mockResolvedValue(5);
      const res = await sendCreated("msg_reactivate_at_cap");
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).action).toBe("membership_upserted");
      expect(mockPrisma.organizationMember.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { deactivatedAt: null } }),
      );
      expect(mockPrisma.orgAuditEvent.create).not.toHaveBeenCalled();
    });

    it("allows the 5th member when current active count is 4", async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
      mockPrisma.organizationMember.count.mockResolvedValue(4);
      const res = await sendCreated("msg_under_cap");
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).action).toBe("membership_upserted");
      expect(mockPrisma.organizationMember.upsert).toHaveBeenCalled();
      expect(mockPrisma.orgAuditEvent.create).not.toHaveBeenCalled();
    });

    it("is a no-op (no audit, no upsert duplication) when member is already active", async () => {
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: "existing-member",
        deactivatedAt: null,
      });
      mockPrisma.organizationMember.count.mockResolvedValue(5);
      const res = await sendCreated("msg_already_active");
      expect(res.statusCode).toBe(200);
      // No cap-check path; we go straight to upsert (idempotent for active).
      expect(mockPrisma.organizationMember.upsert).toHaveBeenCalled();
      expect(mockPrisma.orgAuditEvent.create).not.toHaveBeenCalled();
    });

    it("uses the org's settings.memberCap, not the default fallback", async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: "antatlas-org-1",
        settings: { memberCap: 2 },
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);
      mockPrisma.organizationMember.count.mockResolvedValue(2);
      const res = await sendCreated("msg_custom_cap");
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.action).toBe("rejected_member_cap");
      expect(body.memberCap).toBe(2);
    });
  });
});
