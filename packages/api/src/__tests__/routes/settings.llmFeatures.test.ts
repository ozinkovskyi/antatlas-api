import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn(), findMany: vi.fn() },
  organizationSettings: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  // Other tables the test server mounts but doesn't use:
  gitHubConnection: { findUnique: vi.fn() },
  confluenceConnection: { findUnique: vi.fn() },
  slackConnection: { findUnique: vi.fn() },
  champion: { findMany: vi.fn() },
  retentionSweepRun: { findFirst: vi.fn() },
}));

vi.mock("@prisma/client", async () => {
  const actual = await vi.importActual<typeof import("@prisma/client")>("@prisma/client");
  return { ...actual, PrismaClient: vi.fn(() => mockPrisma) };
});

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

const redisMock = vi.hoisted(() => ({
  setex: vi.fn(),
  get: vi.fn(),
  del: vi.fn(),
  set: vi.fn(),
  quit: vi.fn(),
}));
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

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
    mockPrisma.organization.findMany.mockResolvedValue([{ ...MOCK_ORG, members: [{ role: "Owner", joinedAt: new Date(), clerkUserId: "test" }] }]);
  // ADR-004 — `confluenceWritebackEnabled` now flows through the toggle
  // resolver which reads process.env. Pin the env var to "false" so the
  // host env (potentially "true") can't leak into these tests.
  vi.stubEnv("ENABLE_CONFLUENCE_DRAFT_WRITEBACK", "false");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/v1/settings/llm-features (D1)", () => {
  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/llm-features" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  // D1 trust verify: default is OFF — no row means docBodyToLLM=false even
  // though the underlying Prisma column has a default. We don't lean on the
  // DB default for the API contract; we return it explicitly.
  it("returns docBodyToLLM=false and default budget when no settings row exists", async () => {
    mockPrisma.organizationSettings.findUnique.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/llm-features" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toEqual({
      docBodyToLLM: false,
      drafterTokenBudgetPerHour: 10000,
      // K3 — default body cap is 100KB; test env reflects schema default.
      drafterMaxBodyBytes: 100000,
      // T1 — default OFF; operator opts in per-org when diagnosing.
      drafterDebugLogRawOnFailure: false,
      // F2 — read-only env-flag echo; test env defaults to false.
      confluenceWritebackEnabled: false,
    });
    await app.close();
  });

  it("returns the saved values when a settings row exists", async () => {
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({
      docBodyToLLM: true,
      drafterTokenBudgetPerHour: 25000,
      drafterMaxBodyBytes: 200000,
      drafterDebugLogRawOnFailure: true,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/settings/llm-features" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toEqual({
      docBodyToLLM: true,
      drafterTokenBudgetPerHour: 25000,
      drafterMaxBodyBytes: 200000,
      drafterDebugLogRawOnFailure: true,
      confluenceWritebackEnabled: false,
    });
    await app.close();
  });

  // K3 — drafterMaxBodyBytes PUT round-trip + bound checks.
  it("K3 — accepts a drafterMaxBodyBytes within bounds + persists it", async () => {
    mockPrisma.organizationSettings.upsert.mockResolvedValue({});
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({
      docBodyToLLM: false,
      drafterTokenBudgetPerHour: 10000,
      drafterMaxBodyBytes: 150000,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { drafterMaxBodyBytes: 150000 },
    });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.organizationSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ drafterMaxBodyBytes: 150000 }),
      }),
    );
    expect(JSON.parse(res.body).drafterMaxBodyBytes).toBe(150000);
    await app.close();
  });

  it("K3 — rejects drafterMaxBodyBytes below the 10KB floor (typo guard)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { drafterMaxBodyBytes: 5000 },
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.organizationSettings.upsert).not.toHaveBeenCalled();
    await app.close();
  });

  it("K3 — rejects drafterMaxBodyBytes above the 500KB ceiling (prompt-cost guard)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { drafterMaxBodyBytes: 1_000_000 },
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.organizationSettings.upsert).not.toHaveBeenCalled();
    await app.close();
  });

  it("K3 — partial PUT (only drafterMaxBodyBytes) does NOT touch other fields", async () => {
    mockPrisma.organizationSettings.upsert.mockResolvedValue({});
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({
      docBodyToLLM: false,
      drafterTokenBudgetPerHour: 10000,
      drafterMaxBodyBytes: 200000,
      drafterDebugLogRawOnFailure: false,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { drafterMaxBodyBytes: 200000 },
    });
    const upsertCall = mockPrisma.organizationSettings.upsert.mock.calls[0]?.[0];
    expect(upsertCall?.update).toEqual({ drafterMaxBodyBytes: 200000 });
    expect(upsertCall?.update).not.toHaveProperty("docBodyToLLM");
    expect(upsertCall?.update).not.toHaveProperty("drafterTokenBudgetPerHour");
    expect(upsertCall?.update).not.toHaveProperty("drafterDebugLogRawOnFailure");
    await app.close();
  });

  // T1 — opt-in diagnostic for logging Claude's raw response on validator-
  // failure abstain. Default-off behavior was asserted in the GET-with-no-
  // settings test above. Here we pin the PUT round-trip + partial-update
  // contract: setting this flag alone must not touch the other LLM fields.
  it("T1 — accepts drafterDebugLogRawOnFailure=true + persists it", async () => {
    mockPrisma.organizationSettings.upsert.mockResolvedValue({});
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({
      docBodyToLLM: false,
      drafterTokenBudgetPerHour: 10000,
      drafterMaxBodyBytes: 100000,
      drafterDebugLogRawOnFailure: true,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { drafterDebugLogRawOnFailure: true },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      drafterDebugLogRawOnFailure: true,
    });
    const upsertCall = mockPrisma.organizationSettings.upsert.mock.calls[0]?.[0];
    expect(upsertCall?.update).toEqual({ drafterDebugLogRawOnFailure: true });
    expect(upsertCall?.update).not.toHaveProperty("docBodyToLLM");
    expect(upsertCall?.update).not.toHaveProperty("drafterMaxBodyBytes");
    expect(upsertCall?.update).not.toHaveProperty("drafterTokenBudgetPerHour");
    await app.close();
  });
});

describe("PUT /api/v1/settings/llm-features (D1)", () => {
  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { docBodyToLLM: true },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("upserts docBodyToLLM=true and returns the new value", async () => {
    mockPrisma.organizationSettings.upsert.mockResolvedValue({});
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({
      docBodyToLLM: true,
      drafterTokenBudgetPerHour: 10000,
      drafterMaxBodyBytes: 100000,
      drafterDebugLogRawOnFailure: false,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { docBodyToLLM: true },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      docBodyToLLM: true,
      drafterTokenBudgetPerHour: 10000,
      drafterMaxBodyBytes: 100000,
      drafterDebugLogRawOnFailure: false,
    });
    expect(mockPrisma.organizationSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orgId: "org-1" },
        create: expect.objectContaining({ docBodyToLLM: true }),
        update: expect.objectContaining({ docBodyToLLM: true }),
      }),
    );
    await app.close();
  });

  it("upserts drafterTokenBudgetPerHour alone (partial update — does NOT touch docBodyToLLM)", async () => {
    mockPrisma.organizationSettings.upsert.mockResolvedValue({});
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({
      docBodyToLLM: false,
      drafterTokenBudgetPerHour: 50000,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { drafterTokenBudgetPerHour: 50000 },
    });
    expect(res.statusCode).toBe(200);
    // The crucial test: the upsert data must NOT contain docBodyToLLM key,
    // otherwise an unintended false-write would happen on a partial PUT.
    const upsertCall = mockPrisma.organizationSettings.upsert.mock.calls[0]?.[0];
    expect(upsertCall?.update).toEqual({ drafterTokenBudgetPerHour: 50000 });
    expect(upsertCall?.update).not.toHaveProperty("docBodyToLLM");
    await app.close();
  });

  it("rejects a negative drafterTokenBudgetPerHour (Zod bound)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { drafterTokenBudgetPerHour: -1 },
    });
    expect(res.statusCode).toBe(400);
    expect(mockPrisma.organizationSettings.upsert).not.toHaveBeenCalled();
    await app.close();
  });

  // Win #23 — the budget cap was raised to BUDGET_UNLIMITED_SENTINEL
  // (2_000_000_000) to support the "Unlimited" UI toggle. Anything
  // OVER the sentinel is still rejected; values at-or-below pass.
  it("accepts the BUDGET_UNLIMITED_SENTINEL (2_000_000_000) — Win #23 'Unlimited' toggle", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { drafterTokenBudgetPerHour: 2_000_000_000 },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("rejects a budget above the sentinel cap (Zod bound)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { drafterTokenBudgetPerHour: 2_000_000_001 },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("rejects a non-boolean docBodyToLLM (Zod type guard)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: { docBodyToLLM: "yes" },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("accepts an empty body (no-op upsert) — useful for explicit revert flow", async () => {
    mockPrisma.organizationSettings.upsert.mockResolvedValue({});
    mockPrisma.organizationSettings.findUnique.mockResolvedValue({
      docBodyToLLM: false,
      drafterTokenBudgetPerHour: 10000,
    });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/settings/llm-features",
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const upsertCall = mockPrisma.organizationSettings.upsert.mock.calls[0]?.[0];
    expect(upsertCall?.update).toEqual({});
    await app.close();
  });
});
