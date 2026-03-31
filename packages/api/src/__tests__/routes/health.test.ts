import { vi, describe, it, expect } from "vitest";

vi.mock("@prisma/client", () => {
  const m = {
    organization: { findFirst: vi.fn(), create: vi.fn() },
    freshnessScore: { groupBy: vi.fn(), findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
    confluencePage: { findMany: vi.fn() },
    repository: { findMany: vi.fn(), findFirst: vi.fn() },
    file: { findMany: vi.fn() },
    serviceNode: { findMany: vi.fn(), findFirst: vi.fn() },
    serviceEdge: { findMany: vi.fn() },
    trailEvent: { findMany: vi.fn(), findFirst: vi.fn() },
    slackConnection: { upsert: vi.fn(), findFirst: vi.fn() },
    champion: { create: vi.fn(), delete: vi.fn(), findMany: vi.fn() },
    gitHubConnection: { findFirst: vi.fn(), upsert: vi.fn() },
    confluenceConnection: { findFirst: vi.fn() },
  };
  return { PrismaClient: vi.fn(() => m) };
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

describe("GET /health", () => {
  it("returns 200 with status:ok", async () => {
    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/health" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe("ok");
    expect(body.timestamp).toBeDefined();
    await app.close();
  });
});
