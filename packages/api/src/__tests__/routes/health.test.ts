import { vi, describe, it, expect, beforeEach } from "vitest";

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

// S3.4 — Worker version chip surface. /api/v1/health/worker reads the
// redis key the worker writes on boot and returns it alongside the
// API's own identity. The frontend uses this to render a chip that
// goes amber on `worker.gitSha !== api.gitSha` (deploy skew).
describe("GET /api/v1/health/worker", () => {
  beforeEach(() => {
    redisMock.set.mockReset();
    redisMock.get.mockReset();
    redisMock.del.mockReset();
  });

  it("returns api identity + worker record when worker is online", async () => {
    redisMock.get.mockResolvedValueOnce(
      JSON.stringify({
        pid: 12345,
        gitSha: "abc1234",
        bootedAt: "2026-05-16T08:00:00.000Z",
        lastHeartbeatAt: "2026-05-16T10:00:00.000Z",
        lastJobCompletedAt: "2026-05-16T09:59:30.000Z",
        waitingCount: 12,
      }),
    );

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.worker).toEqual({
      pid: 12345,
      gitSha: "abc1234",
      bootedAt: "2026-05-16T08:00:00.000Z",
      lastHeartbeatAt: "2026-05-16T10:00:00.000Z",
      lastJobCompletedAt: "2026-05-16T09:59:30.000Z",
      waitingCount: 12,
    });
    expect(body.api).toMatchObject({
      pid: expect.any(Number),
      gitSha: expect.any(String),
      startedAt: expect.any(String),
    });
    expect(redisMock.get).toHaveBeenCalledWith("antatlas:worker:health");
    await app.close();
  });

  it("returns worker:null when the record is missing the new heartbeat fields (forward-compat guard)", async () => {
    // A worker on the pre-S5 build would write only the legacy
    // pid/gitSha/startedAt shape. We refuse to send a partial
    // record the frontend can't interpret — that's a clear "worker
    // is on an old build" signal via offline pill + deploy-skew
    // chip (since api.gitSha will differ).
    redisMock.get.mockResolvedValueOnce(
      JSON.stringify({ pid: 12345, gitSha: "abc1234", startedAt: "2026-05-16T08:00:00.000Z" }),
    );

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.worker).toBeNull();
    await app.close();
  });

  it("accepts lastJobCompletedAt: null (idle worker, no completed jobs yet)", async () => {
    redisMock.get.mockResolvedValueOnce(
      JSON.stringify({
        pid: 12345,
        gitSha: "abc1234",
        bootedAt: "2026-05-16T08:00:00.000Z",
        lastHeartbeatAt: "2026-05-16T10:00:00.000Z",
        lastJobCompletedAt: null,
        waitingCount: 0,
      }),
    );

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.worker).toMatchObject({
      lastJobCompletedAt: null,
      waitingCount: 0,
    });
    await app.close();
  });

  it("returns worker:null when the key is missing (worker offline)", async () => {
    redisMock.get.mockResolvedValueOnce(null);

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.worker).toBeNull();
    expect(body.api.pid).toBe(process.pid);
    await app.close();
  });

  it("returns worker:null when the key contains malformed JSON (defense in depth)", async () => {
    redisMock.get.mockResolvedValueOnce("not-json");

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.worker).toBeNull();
    await app.close();
  });

  it("returns worker:null on redis read failure (must not 500 a UI poll)", async () => {
    redisMock.get.mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.worker).toBeNull();
    await app.close();
  });
});
