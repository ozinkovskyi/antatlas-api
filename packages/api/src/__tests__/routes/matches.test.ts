import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn() },
  docCodeMatch: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  matchDecisionLog: { create: vi.fn() },
}));

const sharedHelpers = vi.hoisted(() => ({
  approveMatch: vi.fn(),
  rejectMatch: vi.fn(),
  deferMatch: vi.fn(),
  editMatch: vi.fn(),
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

vi.mock("@antatlas/shared", async () => {
  const actual = await vi.importActual<typeof import("@antatlas/shared")>("@antatlas/shared");
  return {
    ...actual,
    approveMatch: sharedHelpers.approveMatch,
    rejectMatch: sharedHelpers.rejectMatch,
    deferMatch: sharedHelpers.deferMatch,
    editMatch: sharedHelpers.editMatch,
  };
});

vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));

const redisMock = vi.hoisted(() => ({ set: vi.fn(), get: vi.fn(), del: vi.fn(), quit: vi.fn() }));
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

const baseMatch = {
  id: "match-1",
  orgId: "org-1",
  docSourceId: "ds-1",
  status: "needs_review",
  repoId: "repo-1",
  specId: null,
  serviceId: null,
  signals: [
    {
      type: "repo_url",
      source: "regex",
      value: "github.com/acme/api",
      weight: 1.0,
      evidenceText: "https://github.com/acme/api",
      evidenceLocation: "content:0-30",
      createdAt: new Date(),
    },
  ],
  repo: { id: "repo-1", name: "api", fullName: "acme/api" },
  spec: null,
  service: null,
  freshnessStates: [],
};

function setupAuth() {
  mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
}

describe("GET /api/v1/matches/:id/evidence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("returns evidence DTO shaped for the UI", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue(baseMatch);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.matchId).toBe("match-1");
    expect(body.docSourceId).toBe("ds-1");
    expect(body.status).toBe("needs_review");
    expect(body.target).toEqual({
      kind: "repo",
      id: "repo-1",
      name: "acme/api",
      url: "https://github.com/acme/api",
    });
    expect(body.signals).toHaveLength(1);
    expect(body.signals[0].type).toBe("repo_url");
    // freshness withheld for non-trusted statuses
    expect(body.freshness).toBeNull();
    await app.close();
  });

  it("exposes freshness only for auto_linked/confirmed statuses", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue({
      ...baseMatch,
      status: "auto_linked",
      freshnessStates: [{ state: "fresh", reason: "doc updated", computedAt: new Date() }],
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });

    const body = JSON.parse(res.body);
    expect(body.freshness).toEqual({ state: "fresh", reason: "doc updated" });
    await app.close();
  });

  it("withholds freshness for needs_review even if a row exists", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue({
      ...baseMatch,
      status: "needs_review",
      freshnessStates: [{ state: "stale", reason: "x", computedAt: new Date() }],
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });

    const body = JSON.parse(res.body);
    expect(body.freshness).toBeNull();
    await app.close();
  });

  it("resolves a spec target when the match links to a spec (T6)", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue({
      ...baseMatch,
      repoId: null,
      repo: null,
      specId: "spec-1",
      spec: { id: "spec-1", title: "Payments OpenAPI", source: "github", externalId: "openapi.yaml" },
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });

    const body = JSON.parse(res.body);
    expect(body.target).toEqual({
      kind: "spec",
      id: "spec-1",
      name: "Payments OpenAPI",
      url: null,
    });
    await app.close();
  });

  it("404s when match belongs to a different org", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue({ ...baseMatch, orgId: "other-org" });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/match-1/evidence" });

    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("404s when match does not exist", async () => {
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue(null);

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/matches/missing/evidence" });

    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe("POST /api/v1/matches/:id/{approve,reject,defer,edit}", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupAuth();
    mockPrisma.docCodeMatch.findUnique.mockResolvedValue(baseMatch);
    sharedHelpers.approveMatch.mockResolvedValue({ ...baseMatch, status: "confirmed" });
    sharedHelpers.rejectMatch.mockResolvedValue({ ...baseMatch, status: "rejected" });
    sharedHelpers.deferMatch.mockResolvedValue({ ...baseMatch, status: "deferred" });
    sharedHelpers.editMatch.mockResolvedValue({ ...baseMatch, status: "confirmed", repoId: "repo-99" });
  });

  it("approve calls approveMatch with the user/org/match ids", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/approve",
      payload: { reason: "looks right" },
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.approveMatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        matchId: "match-1",
        orgId: "org-1",
        userId: MOCK_USER_ID,
        reason: "looks right",
      }),
    );
    await app.close();
  });

  it("reject requires a reason", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/reject",
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    expect(sharedHelpers.rejectMatch).not.toHaveBeenCalled();
    await app.close();
  });

  it("reject with reason calls rejectMatch", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/reject",
      payload: { reason: "wrong repo" },
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.rejectMatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ matchId: "match-1", reason: "wrong repo" }),
    );
    await app.close();
  });

  it("defer calls deferMatch", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/defer",
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.deferMatch).toHaveBeenCalled();
    await app.close();
  });

  it("edit retargets to a different repo", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/edit",
      payload: { target: { kind: "repo", id: "repo-99" }, reason: "actually it's the other repo" },
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.editMatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        matchId: "match-1",
        repoId: "repo-99",
        specId: null,
        serviceId: null,
        reason: "actually it's the other repo",
      }),
    );
    await app.close();
  });

  it("edit retargets to a spec (T6 — Spec FK exists; ingestion deferred)", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/edit",
      payload: { target: { kind: "spec", id: "spec-7" }, reason: "spec match" },
    });

    expect(res.statusCode).toBe(200);
    expect(sharedHelpers.editMatch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        matchId: "match-1",
        repoId: null,
        specId: "spec-7",
        serviceId: null,
        reason: "spec match",
      }),
    );
    await app.close();
  });

  it("edit rejects an invalid kind", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/matches/match-1/edit",
      payload: { target: { kind: "team", id: "x" }, reason: "no" },
    });

    expect(res.statusCode).toBe(400);
    await app.close();
  });
});
