import { vi, describe, it, expect, beforeEach } from "vitest";

vi.mock("@prisma/client", () => {
  const m = {
    organization: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn() },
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

const redisMock = vi.hoisted(() => ({
  set: vi.fn(),
  get: vi.fn(),
  del: vi.fn(),
  quit: vi.fn(),
  // Per-pid health key surface — added when the endpoint started
  // returning workers[] (orphan-worker observability). Existing tests
  // get [] back by default so they fall through to the legacy
  // WORKER_HEALTH_KEY path their fixtures expect.
  keys: vi.fn(async () => []),
  mget: vi.fn(),
}));
vi.mock("ioredis", () => ({
  default: vi.fn(() => redisMock),
  Redis: vi.fn(() => redisMock),
}));

// opsAlerts mocked so we can assert "fired exactly once per episode"
// without actually hitting Slack. The route imports both
// `notifyDeploySkew` and `resetDeploySkewDedupe` — mock both.
const mockNotifyDeploySkew = vi.hoisted(() => vi.fn());
const mockResetDeploySkewDedupe = vi.hoisted(() => vi.fn());
vi.mock("../../services/opsAlerts.js", () => ({
  notifyDeploySkew: mockNotifyDeploySkew,
  resetDeploySkewDedupe: mockResetDeploySkewDedupe,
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
    redisMock.keys.mockReset();
    redisMock.mget.mockReset();
    // Default: no per-pid keys → endpoint falls through to legacy
    // WORKER_HEALTH_KEY path. Tests that exercise the new per-pid
    // surface override this in their own setup.
    redisMock.keys.mockResolvedValue([]);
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

// Deploy-skew tracking — `/api/v1/health/worker` records the first
// observation timestamp when api.gitSha ≠ worker.gitSha (skewSince) and
// fires a debounced Slack alert. SHAs match again → both reset.
describe("GET /api/v1/health/worker — deploy-skew tracking", () => {
  // SKEW_SINCE is module-scope on the route — reset between tests
  // so order doesn't leak state. The route exports a test-only hook.
  let resetSkewState: () => void;
  beforeEach(async () => {
    redisMock.set.mockReset();
    redisMock.get.mockReset();
    redisMock.del.mockReset();
    mockNotifyDeploySkew.mockReset();
    mockResetDeploySkewDedupe.mockReset();
    const mod = await import("../../routes/health.js");
    resetSkewState = mod._resetSkewStateForTests;
    resetSkewState();
  });

  // Helper: build a worker heartbeat record with a controllable gitSha.
  // The api's gitSha comes from gitShaShort() reading .git/HEAD of the
  // antatlas-api repo at test boot — we never assume a literal value;
  // we either MATCH it (by reading the response first) or pick a
  // string we can be sure is DIFFERENT.
  function workerRecord(gitSha: string) {
    return JSON.stringify({
      pid: 99999,
      gitSha,
      bootedAt: "2026-05-21T08:00:00.000Z",
      lastHeartbeatAt: "2026-05-21T10:00:00.000Z",
      lastJobCompletedAt: null,
      waitingCount: 0,
    });
  }

  it("skewSince=null when api and worker SHAs match", async () => {
    const app = await buildTestServer();

    // First request: get the api's actual gitSha.
    redisMock.get.mockResolvedValueOnce(workerRecord("placeholder")); // throwaway to read api
    const probe = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const apiSha = JSON.parse(probe.body).api.gitSha;
    resetSkewState();

    // Second request: matching worker.
    redisMock.get.mockResolvedValueOnce(workerRecord(apiSha));
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const body = JSON.parse(res.body);
    expect(body.skewSince).toBeNull();
    expect(body.worker.gitSha).toBe(apiSha);
    await app.close();
  });

  it("skewSince becomes an ISO timestamp when SHAs first diverge", async () => {
    const app = await buildTestServer();
    redisMock.get.mockResolvedValueOnce(workerRecord("ZZZ_DEFINITELY_NOT_API_SHA"));
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const body = JSON.parse(res.body);
    expect(body.skewSince).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    await app.close();
  });

  it("skewSince is STABLE across repeat polls within the same episode (not reset on each request)", async () => {
    const app = await buildTestServer();
    redisMock.get.mockResolvedValue(workerRecord("ZZZ_DEFINITELY_NOT_API_SHA"));

    const r1 = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const ts1 = JSON.parse(r1.body).skewSince;
    // Even a tiny delay would be enough for a "reset every request"
    // implementation to produce a NEW timestamp. We assert stability.
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const ts2 = JSON.parse(r2.body).skewSince;

    expect(ts1).not.toBeNull();
    expect(ts2).toBe(ts1);
    await app.close();
  });

  it("skewSince resets to null on the request where SHAs match again", async () => {
    const app = await buildTestServer();

    // Episode opens.
    redisMock.get.mockResolvedValueOnce(workerRecord("ZZZ_DEFINITELY_NOT_API_SHA"));
    const r1 = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    expect(JSON.parse(r1.body).skewSince).not.toBeNull();
    const apiSha = JSON.parse(r1.body).api.gitSha;

    // Match restored.
    redisMock.get.mockResolvedValueOnce(workerRecord(apiSha));
    const r2 = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    expect(JSON.parse(r2.body).skewSince).toBeNull();
    await app.close();
  });

  it("skewSince stays null when worker is offline (don't conflate offline with skew)", async () => {
    const app = await buildTestServer();
    redisMock.get.mockResolvedValueOnce(null);
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const body = JSON.parse(res.body);
    expect(body.worker).toBeNull();
    expect(body.skewSince).toBeNull();
    await app.close();
  });

  it("after an episode closes and a NEW mismatch appears, skewSince is a FRESH timestamp (not the old one)", async () => {
    const app = await buildTestServer();

    // Probe to get apiSha.
    redisMock.get.mockResolvedValueOnce(workerRecord("placeholder"));
    const probe = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const apiSha = JSON.parse(probe.body).api.gitSha;
    resetSkewState();

    // First skew episode opens.
    redisMock.get.mockResolvedValueOnce(workerRecord("OLD_MISMATCH"));
    const r1 = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const ts1 = JSON.parse(r1.body).skewSince;

    // Episode closes — SHAs match again.
    redisMock.get.mockResolvedValueOnce(workerRecord(apiSha));
    await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    // Detectable gap before the second episode opens.
    await new Promise((r) => setTimeout(r, 10));

    // New episode opens with a different mismatched SHA.
    redisMock.get.mockResolvedValueOnce(workerRecord("NEW_MISMATCH"));
    const r2 = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const ts2 = JSON.parse(r2.body).skewSince;

    expect(ts1).not.toBeNull();
    expect(ts2).not.toBeNull();
    expect(ts2).not.toBe(ts1);
    await app.close();
  });

  // ─── opsAlerts integration ─────────────────────────────────────────────
  // The route is responsible for firing notifyDeploySkew on the FIRST
  // mismatch per episode and resetting the dedupe when SHAs match again.
  // These tests pin that contract from the route side.

  it("fires notifyDeploySkew exactly ONCE on first mismatch, not on repeat polls", async () => {
    const app = await buildTestServer();
    redisMock.get.mockResolvedValue(workerRecord("ZZZ_DEFINITELY_NOT_API_SHA"));

    await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    expect(mockNotifyDeploySkew).toHaveBeenCalledTimes(1);
    const arg = mockNotifyDeploySkew.mock.calls[0]![0]!;
    expect(arg.workerSha).toBe("ZZZ_DEFINITELY_NOT_API_SHA");
    expect(arg.observedAt).toBeInstanceOf(Date);
    expect(typeof arg.apiSha).toBe("string");
    expect(arg.apiSha.length).toBeGreaterThan(0);
    await app.close();
  });

  it("does NOT fire notifyDeploySkew when SHAs match", async () => {
    const app = await buildTestServer();
    // Probe for apiSha.
    redisMock.get.mockResolvedValueOnce(workerRecord("placeholder"));
    const probe = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const apiSha = JSON.parse(probe.body).api.gitSha;
    resetSkewState();
    mockNotifyDeploySkew.mockReset();

    redisMock.get.mockResolvedValueOnce(workerRecord(apiSha));
    await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    expect(mockNotifyDeploySkew).not.toHaveBeenCalled();
    await app.close();
  });

  it("calls resetDeploySkewDedupe when SHAs match again after a skew episode", async () => {
    const app = await buildTestServer();
    // Probe for apiSha.
    redisMock.get.mockResolvedValueOnce(workerRecord("placeholder"));
    const probe = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const apiSha = JSON.parse(probe.body).api.gitSha;
    resetSkewState();
    mockNotifyDeploySkew.mockReset();
    mockResetDeploySkewDedupe.mockReset();

    // Open episode.
    redisMock.get.mockResolvedValueOnce(workerRecord("ZZZ_DEFINITELY_NOT_API_SHA"));
    await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    expect(mockResetDeploySkewDedupe).not.toHaveBeenCalled();

    // Close episode.
    redisMock.get.mockResolvedValueOnce(workerRecord(apiSha));
    await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    expect(mockResetDeploySkewDedupe).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("does NOT call resetDeploySkewDedupe on a request that finds NO skew + NO prior episode (idle)", async () => {
    // We don't want to spam reset() on every idle health-check; it
    // should only fire on a real transition from skew → match.
    const app = await buildTestServer();
    // Probe for apiSha + reset state.
    redisMock.get.mockResolvedValueOnce(workerRecord("placeholder"));
    const probe = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const apiSha = JSON.parse(probe.body).api.gitSha;
    resetSkewState();
    mockResetDeploySkewDedupe.mockReset();

    // Matching request, no prior skew.
    redisMock.get.mockResolvedValueOnce(workerRecord(apiSha));
    await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    expect(mockResetDeploySkewDedupe).not.toHaveBeenCalled();
    await app.close();
  });

  it("does NOT fire notifyDeploySkew when worker is offline (worker null is a DIFFERENT problem)", async () => {
    // The 🔴 'Updates paused' pill handles worker-offline. We must
    // never double-up with a skew alert that would confuse ops.
    const app = await buildTestServer();
    redisMock.get.mockResolvedValueOnce(null);
    await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    expect(mockNotifyDeploySkew).not.toHaveBeenCalled();
    await app.close();
  });

  it("preserves skewSince across a worker-offline blip mid-episode (skew → offline → skew = same timestamp)", async () => {
    const app = await buildTestServer();

    // Open episode.
    redisMock.get.mockResolvedValueOnce(workerRecord("ZZZ_DEFINITELY_NOT_API_SHA"));
    const r1 = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const ts1 = JSON.parse(r1.body).skewSince;
    expect(ts1).not.toBeNull();

    // Worker briefly offline — no transition either way.
    redisMock.get.mockResolvedValueOnce(null);
    await app.inject({ method: "GET", url: "/api/v1/health/worker" });

    // Detectable gap so a hypothetical "reset on every request"
    // implementation would produce a different timestamp.
    await new Promise((r) => setTimeout(r, 10));

    // Worker back online with the SAME mismatched SHA — still in the
    // same episode, timestamp must NOT have moved.
    redisMock.get.mockResolvedValueOnce(workerRecord("ZZZ_DEFINITELY_NOT_API_SHA"));
    const r3 = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const ts3 = JSON.parse(r3.body).skewSince;

    expect(ts3).toBe(ts1);
    // And notifyDeploySkew must NOT fire again — same episode.
    expect(mockNotifyDeploySkew).toHaveBeenCalledTimes(1);
    await app.close();
  });
});

// ────────────────────────────────────────────────────────────────────
// Per-pid workers[] surface — orphan/multi-worker observability
// ────────────────────────────────────────────────────────────────────
//
// The endpoint now returns ALL live workers (one record per per-pid
// key) so the dashboard can flag multi-worker state BEFORE the boot
// guard refuses-to-start. `worker:` is kept = `workers[0]` for
// back-compat with existing UI consumers; `multiWorker` / `workerShaSkew`
// are new fields the pill renders against.

describe("GET /api/v1/health/worker — workers[] per-pid surface", () => {
  let resetSkewState: () => void;
  beforeEach(async () => {
    redisMock.get.mockReset();
    redisMock.keys.mockReset();
    redisMock.mget.mockReset();
    mockNotifyDeploySkew.mockReset();
    mockResetDeploySkewDedupe.mockReset();
    const mod = await import("../../routes/health.js");
    resetSkewState = mod._resetSkewStateForTests;
    resetSkewState();
  });

  function record(pid: number, gitSha: string) {
    return JSON.stringify({
      pid,
      gitSha,
      bootedAt: "2026-05-26T10:00:00.000Z",
      lastHeartbeatAt: "2026-05-26T11:00:00.000Z",
      lastJobCompletedAt: null,
      waitingCount: 0,
    });
  }

  it("returns workers[] when per-pid keys exist; back-compat `worker:` = workers[0]", async () => {
    redisMock.keys.mockResolvedValueOnce([
      "antatlas:worker:health:1000",
      "antatlas:worker:health:2000",
    ]);
    redisMock.mget.mockResolvedValueOnce([
      record(1000, "aaa1111"),
      record(2000, "aaa1111"),
    ]);

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const body = JSON.parse(res.body);

    expect(body.workers).toHaveLength(2);
    expect(body.workers.map((w: { pid: number }) => w.pid).sort()).toEqual([1000, 2000]);
    expect(body.multiWorker).toBe(true);
    expect(body.workerShaSkew).toBe(false); // both on same sha
    expect(body.worker).toMatchObject({ pid: 1000 }); // back-compat = first
    // Legacy key NOT consulted when per-pid keys present.
    expect(redisMock.get).not.toHaveBeenCalled();
    await app.close();
  });

  it("flags workerShaSkew=true when ≥2 distinct gitShas observed (orphan state)", async () => {
    redisMock.keys.mockResolvedValueOnce([
      "antatlas:worker:health:1000",
      "antatlas:worker:health:2000",
    ]);
    redisMock.mget.mockResolvedValueOnce([
      record(1000, "aaa1111"),
      record(2000, "bbb2222"),
    ]);

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const body = JSON.parse(res.body);

    expect(body.workers).toHaveLength(2);
    expect(body.multiWorker).toBe(true);
    expect(body.workerShaSkew).toBe(true);
    await app.close();
  });

  it("workerShaSkew=false on single-worker (single sha by definition)", async () => {
    redisMock.keys.mockResolvedValueOnce(["antatlas:worker:health:1000"]);
    redisMock.mget.mockResolvedValueOnce([record(1000, "aaa1111")]);

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const body = JSON.parse(res.body);

    expect(body.workers).toHaveLength(1);
    expect(body.multiWorker).toBe(false);
    expect(body.workerShaSkew).toBe(false);
    expect(body.worker).toMatchObject({ pid: 1000 });
    await app.close();
  });

  it("falls back to legacy WORKER_HEALTH_KEY when no per-pid keys exist (deprecation-window readers)", async () => {
    redisMock.keys.mockResolvedValueOnce([]); // no per-pid yet
    redisMock.get.mockResolvedValueOnce(record(9999, "old1234"));

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const body = JSON.parse(res.body);

    expect(body.workers).toHaveLength(1);
    expect(body.worker).toMatchObject({ pid: 9999, gitSha: "old1234" });
    expect(body.multiWorker).toBe(false);
    expect(redisMock.get).toHaveBeenCalledWith("antatlas:worker:health");
    await app.close();
  });

  it("filters expired keys returned as null by MGET race", async () => {
    // KEYS returns 2 entries; MGET returns one as null because the
    // TTL fired between the two redis calls. The endpoint must
    // tolerate this gracefully and surface only the live record.
    redisMock.keys.mockResolvedValueOnce([
      "antatlas:worker:health:1000",
      "antatlas:worker:health:2000",
    ]);
    redisMock.mget.mockResolvedValueOnce([record(1000, "aaa1111"), null]);

    const app = await buildTestServer();
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const body = JSON.parse(res.body);

    expect(body.workers).toHaveLength(1);
    expect(body.workers[0]).toMatchObject({ pid: 1000 });
    expect(body.multiWorker).toBe(false);
    await app.close();
  });

  it("skewSince stays null when ANY worker matches api.gitSha (orphan ≠ skew)", async () => {
    // Multi-worker orphan with one matching the API and one not.
    // Pre-fix behavior: api↔worker skew + workerShaSkew both fire.
    // Post-fix: api considers itself "synced" because at least one
    // worker matches; workerShaSkew is the separate signal for the
    // orphan-worker pill.
    const app = await buildTestServer();
    // Probe the API sha.
    redisMock.keys.mockResolvedValueOnce(["antatlas:worker:health:1000"]);
    redisMock.mget.mockResolvedValueOnce([record(1000, "placeholder")]);
    const probe = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const apiSha = JSON.parse(probe.body).api.gitSha;
    resetSkewState();
    mockNotifyDeploySkew.mockReset();

    // Now multi-worker: one matches api, one doesn't.
    redisMock.keys.mockResolvedValueOnce([
      "antatlas:worker:health:1000",
      "antatlas:worker:health:2000",
    ]);
    redisMock.mget.mockResolvedValueOnce([
      record(1000, apiSha),
      record(2000, "stale123"),
    ]);
    const res = await app.inject({ method: "GET", url: "/api/v1/health/worker" });
    const body = JSON.parse(res.body);

    expect(body.skewSince).toBeNull();
    expect(body.workerShaSkew).toBe(true);
    expect(mockNotifyDeploySkew).not.toHaveBeenCalled();
    await app.close();
  });
});
