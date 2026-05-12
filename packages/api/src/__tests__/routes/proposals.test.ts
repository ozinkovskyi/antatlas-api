import { vi, describe, it, expect, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  organization: { findFirst: vi.fn() },
  docUpdateProposal: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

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

const baseProposal = {
  id: "proposal-1",
  orgId: "org-1",
  matchId: "match-1",
  docSourceId: "ds-1",
  triggeringState: "drifting" as const,
  status: "open" as const,
  changeSummary: "API renamed",
  relatedEventIds: [],
  dismissedReason: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  docSource: { id: "ds-1", title: "Some doc", url: null },
  match: { id: "match-1", status: "auto_linked", repoId: "repo-1", specId: null, serviceId: null },
};

describe("GET /api/v1/proposals", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
  });

  it("returns 401 without auth", async () => {
    const app = await buildTestServer({ getUserId: () => null });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("lists open proposals for the org by default", async () => {
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([baseProposal]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({ method: "GET", url: "/api/v1/proposals" });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.proposals).toHaveLength(1);
    expect(body.proposals[0].id).toBe("proposal-1");
    expect(mockPrisma.docUpdateProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ orgId: "org-1", status: "open" }),
      }),
    );
    await app.close();
  });

  it("filters by matchId when provided", async () => {
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/proposals?matchId=match-99" });
    expect(mockPrisma.docUpdateProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ matchId: "match-99" }),
      }),
    );
    await app.close();
  });

  it("filters by status when provided", async () => {
    mockPrisma.docUpdateProposal.findMany.mockResolvedValue([]);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    await app.inject({ method: "GET", url: "/api/v1/proposals?status=dismissed" });
    expect(mockPrisma.docUpdateProposal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "dismissed" }),
      }),
    );
    await app.close();
  });
});

describe("POST /api/v1/proposals/:id/dismiss", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.organization.findFirst.mockResolvedValue(MOCK_ORG);
  });

  it("dismisses with a reason and returns the updated row", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(baseProposal);
    mockPrisma.docUpdateProposal.update.mockResolvedValue({
      ...baseProposal,
      status: "dismissed",
      dismissedReason: "irrelevant change",
    });

    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/proposals/proposal-1/dismiss",
      payload: { reason: "irrelevant change" },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe("dismissed");
    expect(body.dismissedReason).toBe("irrelevant change");
    await app.close();
  });

  it("requires a non-empty reason", async () => {
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/proposals/proposal-1/dismiss",
      payload: { reason: "" },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("404s when the proposal belongs to a different org", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue({ ...baseProposal, orgId: "other-org" });
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/proposals/proposal-1/dismiss",
      payload: { reason: "no" },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("404s when the proposal does not exist", async () => {
    mockPrisma.docUpdateProposal.findUnique.mockResolvedValue(null);
    const app = await buildTestServer({ getUserId: () => MOCK_USER_ID });
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/proposals/missing/dismiss",
      payload: { reason: "no" },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
