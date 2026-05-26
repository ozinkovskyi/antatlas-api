import { describe, it, expect, vi, beforeEach } from "vitest";

// Boot-edge guard against orphan worker round-robin. The guard's three
// promises are pinned by these tests:
//   1. No conflicts (fresh redis OR only our own key) → key written,
//      no exit, no false-block.
//   2. Live conflict on different sha → exit(2), conflict-list logged
//      so the operator can copy-paste `kill <pids>`.
//   3. Stale key whose pid is DEAD (process.kill 0 throws) → ignored;
//      no false-block during the 90s TTL window after a SIGKILL'd
//      worker. Without this the next legitimate boot would fail.

vi.mock("@antatlas/shared", () => ({
  gitShaShort: () => "abc1234",
}));

import {
  assertSoleWorker,
  releaseSoleWorker,
  refreshSoleWorkerKey,
  WORKER_SINGLETON_KEY_PREFIX,
  WORKER_SINGLETON_KEY_TTL_SEC,
} from "../workerSingletonGuard.js";

interface RedisStubState {
  keys: Map<string, string>;
}

function buildRedisStub(initialKeys: Record<string, string> = {}) {
  const state: RedisStubState = { keys: new Map(Object.entries(initialKeys)) };
  return {
    state,
    keys: vi.fn(async (pattern: string) => {
      // Implement the subset of glob we need: trailing-* prefix match.
      const prefix = pattern.replace(/\*$/, "");
      return Array.from(state.keys.keys()).filter((k) => k.startsWith(prefix));
    }),
    get: vi.fn(async (key: string) => state.keys.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, _mode?: string, _ttl?: number) => {
      state.keys.set(key, value);
      return "OK";
    }),
    del: vi.fn(async (key: string) => {
      const had = state.keys.has(key);
      state.keys.delete(key);
      return had ? 1 : 0;
    }),
  } as const;
}

function buildLogger() {
  return {
    error: vi.fn(),
    info: vi.fn(),
  };
}

describe("workerSingletonGuard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("assertSoleWorker", () => {
    it("(no conflicts) writes the per-pid key and does not exit when redis is fresh", async () => {
      const redis = buildRedisStub();
      const logger = buildLogger();
      const exit = vi.fn();

      await assertSoleWorker(redis as never, logger, {
        myPid: 1000,
        mySha: "abc1234",
        isPidAlive: () => true, // irrelevant — no keys to check
        exit: exit as never,
      });

      expect(exit).not.toHaveBeenCalled();
      expect(redis.set).toHaveBeenCalledWith(
        `${WORKER_SINGLETON_KEY_PREFIX}1000`,
        "abc1234",
        "EX",
        WORKER_SINGLETON_KEY_TTL_SEC,
      );
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ myPid: 1000, mySha: "abc1234" }),
        expect.stringContaining("registered as sole worker"),
      );
    });

    it("(no conflicts) ignores our own existing key without complaining", async () => {
      // Edge: the heartbeat may have run before a controlled restart;
      // our own per-pid key shouldn't conflict with ourselves.
      const redis = buildRedisStub({
        [`${WORKER_SINGLETON_KEY_PREFIX}1000`]: "abc1234",
      });
      const logger = buildLogger();
      const exit = vi.fn();

      await assertSoleWorker(redis as never, logger, {
        myPid: 1000,
        mySha: "abc1234",
        isPidAlive: () => true,
        exit: exit as never,
      });

      expect(exit).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
      expect(redis.set).toHaveBeenCalledOnce();
    });

    it("(live conflict, different sha) exits with code 2 and logs the kill command", async () => {
      const redis = buildRedisStub({
        [`${WORKER_SINGLETON_KEY_PREFIX}17816`]: "5e4494e",
      });
      const logger = buildLogger();
      const exit = vi.fn();

      await assertSoleWorker(redis as never, logger, {
        myPid: 1000,
        mySha: "abc1234",
        isPidAlive: () => true, // orphan is alive
        exit: exit as never,
      });

      expect(exit).toHaveBeenCalledWith(2);
      const [meta, msg] = logger.error.mock.calls[0]!;
      expect(meta).toMatchObject({
        mySha: "abc1234",
        conflicts: [{ pid: 17816, sha: "5e4494e" }],
      });
      expect(msg).toContain("Refusing to start");
      expect(msg).toContain("kill 17816");
      // Crucially: the key must NOT have been written — otherwise a
      // subsequent guard call would see our own key as another conflict.
      expect(redis.set).not.toHaveBeenCalled();
    });

    it("(live conflict, multiple workers) lists every offending pid in the kill command", async () => {
      const redis = buildRedisStub({
        [`${WORKER_SINGLETON_KEY_PREFIX}17816`]: "5e4494e",
        [`${WORKER_SINGLETON_KEY_PREFIX}17779`]: "5e4494e",
      });
      const logger = buildLogger();
      const exit = vi.fn();

      await assertSoleWorker(redis as never, logger, {
        myPid: 1000,
        mySha: "abc1234",
        isPidAlive: () => true,
        exit: exit as never,
      });

      expect(exit).toHaveBeenCalledWith(2);
      const [, msg] = logger.error.mock.calls[0]!;
      // Both pids must appear; order is set-iteration so we just check
      // each contains the pid.
      expect(msg).toMatch(/17816/);
      expect(msg).toMatch(/17779/);
    });

    it("(stale key, dead pid) does NOT false-block — writes our key and proceeds", async () => {
      // Scenario: a worker on a different sha was SIGKILL'd 30s ago.
      // Its key is still in redis (TTL up to 90s). isPidAlive returns
      // false for that pid because the process is gone. We must NOT
      // refuse-to-start — that would lock out clean reboots for the
      // full TTL window after every SIGKILL.
      const redis = buildRedisStub({
        [`${WORKER_SINGLETON_KEY_PREFIX}9999`]: "5e4494e",
      });
      const logger = buildLogger();
      const exit = vi.fn();

      await assertSoleWorker(redis as never, logger, {
        myPid: 1000,
        mySha: "abc1234",
        isPidAlive: (pid) => pid !== 9999, // 9999 is dead
        exit: exit as never,
      });

      expect(exit).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
      expect(redis.set).toHaveBeenCalledWith(
        `${WORKER_SINGLETON_KEY_PREFIX}1000`,
        "abc1234",
        "EX",
        WORKER_SINGLETON_KEY_TTL_SEC,
      );
    });

    it("(matching sha, different pid) accepts coexistence — same code is safe", async () => {
      // BullMQ multi-worker IS the standard scale-out pattern when
      // both workers run the SAME code. The guard only refuses on
      // SHA MISMATCH. Two workers on the same sha (e.g. a controlled
      // horizontal scale-out scenario) is explicitly allowed.
      const redis = buildRedisStub({
        [`${WORKER_SINGLETON_KEY_PREFIX}2000`]: "abc1234",
      });
      const logger = buildLogger();
      const exit = vi.fn();

      await assertSoleWorker(redis as never, logger, {
        myPid: 1000,
        mySha: "abc1234",
        isPidAlive: () => true,
        exit: exit as never,
      });

      expect(exit).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
      expect(redis.set).toHaveBeenCalledOnce();
    });

    it("(malformed key) skips silently — does not crash on garbage", async () => {
      // Defensive: a corrupted key (`antatlas:worker:active:not-a-number`)
      // shouldn't fail the boot. The parseInt yields NaN → we skip.
      const redis = buildRedisStub({
        [`${WORKER_SINGLETON_KEY_PREFIX}notapid`]: "5e4494e",
      });
      const logger = buildLogger();
      const exit = vi.fn();

      await assertSoleWorker(redis as never, logger, {
        myPid: 1000,
        mySha: "abc1234",
        isPidAlive: () => true,
        exit: exit as never,
      });

      expect(exit).not.toHaveBeenCalled();
      expect(redis.set).toHaveBeenCalledOnce();
    });
  });

  describe("releaseSoleWorker", () => {
    it("DELs the per-pid key (clean shutdown)", async () => {
      const redis = buildRedisStub({
        [`${WORKER_SINGLETON_KEY_PREFIX}${process.pid}`]: "abc1234",
      });
      await releaseSoleWorker(redis as never);
      expect(redis.del).toHaveBeenCalledWith(
        `${WORKER_SINGLETON_KEY_PREFIX}${process.pid}`,
      );
    });
  });

  describe("refreshSoleWorkerKey", () => {
    it("refreshes the per-pid key with the same TTL (heartbeat path)", async () => {
      const redis = buildRedisStub();
      await refreshSoleWorkerKey(redis as never);
      expect(redis.set).toHaveBeenCalledWith(
        `${WORKER_SINGLETON_KEY_PREFIX}${process.pid}`,
        "abc1234",
        "EX",
        WORKER_SINGLETON_KEY_TTL_SEC,
      );
    });
  });
});
