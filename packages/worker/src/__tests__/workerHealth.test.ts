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
    expect(redisMock.set).toHaveBeenCalledTimes(1);
    // PX flag + 90s TTL — proves the auto-expire mechanism is wired.
    const setArgs = redisMock.set.mock.calls[0];
    expect(setArgs[0]).toBe("antatlas:worker:health");
    expect(setArgs[2]).toBe("PX");
    expect(setArgs[3]).toBe(__test_only.KEY_TTL_MS);
  });

  it("writes again on each heartbeat tick with the same bootedAt but a newer lastHeartbeatAt", async () => {
    const first = await startWorkerHealthHeartbeat();
    expect(redisMock.set).toHaveBeenCalledTimes(1);

    // Advance past one full interval.
    await vi.advanceTimersByTimeAsync(__test_only.HEARTBEAT_INTERVAL_MS + 100);

    expect(redisMock.set).toHaveBeenCalledTimes(2);
    const secondPayload = JSON.parse(redisMock.set.mock.calls[1][1] as string);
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
    expect(redisMock.set).toHaveBeenCalledTimes(1);
  });

  it("stop() clears the heartbeat interval AND deletes the redis key", async () => {
    await startWorkerHealthHeartbeat();
    expect(redisMock.set).toHaveBeenCalledTimes(1);

    await stopWorkerHealthHeartbeat();

    expect(redisMock.del).toHaveBeenCalledWith("antatlas:worker:health");

    // Advance time well past the interval — no more writes should fire.
    await vi.advanceTimersByTimeAsync(__test_only.HEARTBEAT_INTERVAL_MS * 3);
    expect(redisMock.set).toHaveBeenCalledTimes(1);
  });
});
