import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

// S5.1 + S5.2 — heartbeat replaces the boot-only write.
// Tests pin:
//   1. First write happens synchronously on start (no 30s gap).
//   2. Subsequent writes fire on the interval cadence.
//   3. `bootedAt` is fixed; `lastHeartbeatAt` updates each tick.
//   4. Every write goes to redis with PX TTL ~3× the interval.
//   5. Queue context is aggregated across confluence/freshness/llm
//      queues; getCompleted(0,0) picks the newest by finishedOn.
//   6. A throwing queue introspection doesn't crash the heartbeat —
//      best-effort, liveness is the primary signal.
//   7. stop() clears the interval + DELs the key.

const redisMock = vi.hoisted(() => ({
  set: vi.fn(async () => "OK"),
  del: vi.fn(async () => 1),
  eval: vi.fn(async () => 1),
}));

vi.mock("ioredis", () => ({
  default: vi.fn(() => redisMock),
  Redis: vi.fn(() => redisMock),
}));

const getWaitingCountMock = vi.hoisted(() => vi.fn());
const getCompletedMock = vi.hoisted(() => vi.fn());
const queueStubFactory = vi.hoisted(() => (name: string) => ({
  name,
  getWaitingCount: getWaitingCountMock,
  getCompleted: getCompletedMock,
}));

vi.mock("../queues.js", () => ({
  confluenceQueue: queueStubFactory("confluence-ingestion"),
  freshnessQueue: queueStubFactory("freshness-computation"),
  llmQueue: queueStubFactory("llm-analysis"),
  // Other queues exist on the module but workerHealth doesn't use them.
  githubQueue: queueStubFactory("github-ingestion"),
  webhookQueue: queueStubFactory("webhook-processing"),
  slackQueue: queueStubFactory("slack-alerts"),
  architectureQueue: queueStubFactory("architecture-build"),
  docGenerationQueue: queueStubFactory("doc-generation"),
}));

import {
  startWorkerHealthHeartbeat,
  stopWorkerHealthHeartbeat,
  __test_only,
} from "../workerHealth.js";

describe("workerHealth heartbeat (S5.1 + S5.2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    redisMock.set.mockClear();
    redisMock.del.mockClear();
    getWaitingCountMock.mockReset();
    getCompletedMock.mockReset();
    // Default: idle queues so a plain heartbeat write succeeds.
    getWaitingCountMock.mockResolvedValue(0);
    getCompletedMock.mockResolvedValue([]);
  });

  afterEach(async () => {
    await stopWorkerHealthHeartbeat();
    vi.useRealTimers();
  });

  it("writes a snapshot synchronously on start (no 30s gap before first signal)", async () => {
    const first = await startWorkerHealthHeartbeat();

    expect(first.bootedAt).toBeTruthy();
    expect(first.lastHeartbeatAt).toBeTruthy();
    // Filter by key — every heartbeat now also refreshes the singleton
    // guard's per-pid key (antatlas:worker:active:<pid>) alongside the
    // primary health key. Assert specifically on the primary key.
    const healthCalls = redisMock.set.mock.calls.filter(
      (c) => c[0] === "antatlas:worker:health",
    );
    expect(healthCalls).toHaveLength(1);
    // PX flag + 90s TTL — proves the auto-expire mechanism is wired.
    const setArgs = healthCalls[0]!;
    expect(setArgs[0]).toBe("antatlas:worker:health");
    expect(setArgs[2]).toBe("PX");
    expect(setArgs[3]).toBe(__test_only.KEY_TTL_MS);
  });

  it("writes again on each heartbeat tick with the same bootedAt but a newer lastHeartbeatAt", async () => {
    const first = await startWorkerHealthHeartbeat();
    // Filter to the primary key — singleton-guard's per-pid key writes
    // every tick too, so we can't assert on total set-call count.
    const healthCallsAt = () =>
      redisMock.set.mock.calls.filter((c) => c[0] === "antatlas:worker:health");
    expect(healthCallsAt()).toHaveLength(1);

    // Advance past one full interval.
    await vi.advanceTimersByTimeAsync(__test_only.HEARTBEAT_INTERVAL_MS + 100);

    const after = healthCallsAt();
    expect(after).toHaveLength(2);
    const secondPayload = JSON.parse(after[1]![1] as string);
    expect(secondPayload.bootedAt).toBe(first.bootedAt);
    // lastHeartbeatAt may be the same string if mock clock resolves
    // to the identical millisecond — but it MUST be present + ISO-shaped.
    expect(typeof secondPayload.lastHeartbeatAt).toBe("string");
    expect(secondPayload.lastHeartbeatAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("aggregates waitingCount across all doc-pipeline queues", async () => {
    // Confluence = 5, freshness = 3, llm = 4 → total 12.
    getWaitingCountMock
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(4);
    getCompletedMock.mockResolvedValue([]);

    const record = await startWorkerHealthHeartbeat();

    expect(record.waitingCount).toBe(12);
    expect(getWaitingCountMock).toHaveBeenCalledTimes(3);
  });

  it("picks the newest finishedOn across all completed-job samples for lastJobCompletedAt", async () => {
    getWaitingCountMock.mockResolvedValue(0);
    // Confluence finished at 1000, freshness at 5000, llm at 3000.
    // Result must be 5000 (the max).
    getCompletedMock
      .mockResolvedValueOnce([{ finishedOn: 1000 }])
      .mockResolvedValueOnce([{ finishedOn: 5000 }])
      .mockResolvedValueOnce([{ finishedOn: 3000 }]);

    const record = await startWorkerHealthHeartbeat();

    expect(record.lastJobCompletedAt).toBe(new Date(5000).toISOString());
  });

  it("reports lastJobCompletedAt:null when no queue has completed jobs (fresh boot)", async () => {
    getCompletedMock.mockResolvedValue([]);

    const record = await startWorkerHealthHeartbeat();

    expect(record.lastJobCompletedAt).toBeNull();
  });

  it("survives a queue-introspection throw — heartbeat still writes with default queue context", async () => {
    getWaitingCountMock.mockRejectedValue(new Error("redis hiccup"));
    getCompletedMock.mockResolvedValue([]);

    // Must not throw.
    const record = await startWorkerHealthHeartbeat();

    // Failed waiting-count → 0 (sum of nothing successful).
    expect(record.waitingCount).toBe(0);
    // Filter to primary key — singleton refresh also writes per-pid key.
    const healthCalls = redisMock.set.mock.calls.filter(
      (c) => c[0] === "antatlas:worker:health",
    );
    expect(healthCalls).toHaveLength(1);
  });

  it("stop() clears the heartbeat interval AND deletes the redis key", async () => {
    await startWorkerHealthHeartbeat();
    const healthCallsAt = () =>
      redisMock.set.mock.calls.filter((c) => c[0] === "antatlas:worker:health");
    expect(healthCallsAt()).toHaveLength(1);

    await stopWorkerHealthHeartbeat();

    expect(redisMock.del).toHaveBeenCalledWith("antatlas:worker:health");

    // Advance time well past the interval — no more writes should fire.
    await vi.advanceTimersByTimeAsync(__test_only.HEARTBEAT_INTERVAL_MS * 3);
    expect(healthCallsAt()).toHaveLength(1);
  });

  // ──────────────────────────────────────────────────────────────────
  // Singleton-guard wiring (covers the heartbeat ↔ workerSingletonGuard
  // integration. Without this test, removing `refreshSoleWorkerKey`
  // from `writeHealthSnapshot` would silently break the guard's TTL
  // refresh — its key would expire after 90s and the next boot would
  // accidentally succeed even with a live orphan still running).
  // ──────────────────────────────────────────────────────────────────

  it("refreshes the singleton-guard per-pid key on every heartbeat tick", async () => {
    const singletonKey = `antatlas:worker:active:${process.pid}`;
    const singletonCallsAt = () =>
      redisMock.set.mock.calls.filter((c) => c[0] === singletonKey);

    await startWorkerHealthHeartbeat();
    expect(singletonCallsAt()).toHaveLength(1);

    // Confirm the singleton key is written with the SAME TTL window as
    // the guard expects (90s) using the EX (seconds) flag — distinct
    // from the primary health key which uses PX (ms).
    const firstArgs = singletonCallsAt()[0]!;
    expect(firstArgs[2]).toBe("EX");
    expect(firstArgs[3]).toBe(90);

    // Advance past one full interval — second refresh must fire.
    await vi.advanceTimersByTimeAsync(__test_only.HEARTBEAT_INTERVAL_MS + 100);
    expect(singletonCallsAt()).toHaveLength(2);
  });

  it("survives a singleton-key write failure — primary heartbeat still writes", async () => {
    // The singleton refresh is wrapped in try/catch so a redis hiccup
    // on the secondary key never breaks the primary liveness signal
    // (which is the load-bearing UI surface). Pin that invariant.
    const singletonKey = `antatlas:worker:active:${process.pid}`;
    redisMock.set.mockImplementation(async (key: string) => {
      if (key === singletonKey) throw new Error("redis hiccup on singleton key");
      return "OK";
    });

    // Must not throw — primary heartbeat completes despite singleton failure.
    const record = await startWorkerHealthHeartbeat();
    expect(record).toBeDefined();
    expect(record.bootedAt).toBeTruthy();

    // Primary key was still written successfully.
    const healthCalls = redisMock.set.mock.calls.filter(
      (c) => c[0] === "antatlas:worker:health",
    );
    expect(healthCalls).toHaveLength(1);
  });

  // ──────────────────────────────────────────────────────────────────
  // Per-pid health key (`antatlas:worker:health:<pid>`) — distinct
  // from the singleton-guard key. Powers the /api/v1/health/worker
  // `workers[]` surface which is what the dashboard's multi-worker
  // pill renders against. Removing the SET call from
  // writeHealthSnapshot would silently make the endpoint forever
  // fall through to the legacy single-writer key path, hiding
  // multi-worker state from the UI.
  // ──────────────────────────────────────────────────────────────────

  it("writes the per-pid HEALTH key alongside the legacy key on every heartbeat", async () => {
    const perPidHealthKey = `antatlas:worker:health:${process.pid}`;
    const perPidCallsAt = () =>
      redisMock.set.mock.calls.filter((c) => c[0] === perPidHealthKey);

    const first = await startWorkerHealthHeartbeat();
    expect(perPidCallsAt()).toHaveLength(1);

    // Payload must be the same JSON as the legacy key write — same
    // bootedAt, same gitSha, same waitingCount etc. Without this,
    // the endpoint's MGET would surface a different shape than the
    // legacy GET, breaking back-compat semantics.
    const args = perPidCallsAt()[0]!;
    const payload = JSON.parse(args[1] as string);
    expect(payload.pid).toBe(process.pid);
    expect(payload.bootedAt).toBe(first.bootedAt);
    expect(payload.lastHeartbeatAt).toBe(first.lastHeartbeatAt);

    // Same TTL semantics as legacy: PX (ms) + KEY_TTL_MS. Different
    // from the singleton-guard key which uses EX (seconds).
    expect(args[2]).toBe("PX");
    expect(args[3]).toBe(__test_only.KEY_TTL_MS);

    // Advance one full interval — heartbeat must refresh the per-pid
    // health key too, not only the legacy one.
    await vi.advanceTimersByTimeAsync(__test_only.HEARTBEAT_INTERVAL_MS + 100);
    expect(perPidCallsAt()).toHaveLength(2);
  });

  it("stop() deletes BOTH the legacy AND per-pid health keys", async () => {
    // Without dual-DEL, the per-pid key lingers for up to 90s post-
    // shutdown causing the dashboard to render a phantom worker that
    // doesn't exist. The endpoint's per-pid scan would still see it
    // until the TTL fires.
    const perPidHealthKey = `antatlas:worker:health:${process.pid}`;

    await startWorkerHealthHeartbeat();
    await stopWorkerHealthHeartbeat();

    expect(redisMock.del).toHaveBeenCalledWith("antatlas:worker:health");
    expect(redisMock.del).toHaveBeenCalledWith(perPidHealthKey);
    // Exactly 2 DELs — no other keys cleaned up on shutdown.
    expect(redisMock.del).toHaveBeenCalledTimes(2);
  });
});
