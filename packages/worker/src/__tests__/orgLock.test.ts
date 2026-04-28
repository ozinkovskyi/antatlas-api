import { vi, describe, it, expect, beforeEach } from "vitest";

const redisStore = vi.hoisted(() => new Map<string, string>());

const redisMock = vi.hoisted(() => ({
  set: vi.fn(async (key: string, value: string, _pxFlag?: string, _ttl?: number, nxFlag?: string) => {
    if (nxFlag === "NX") {
      const store = (globalThis as unknown as { __orgLockStore: Map<string, string> }).__orgLockStore;
      if (store.has(key)) return null;
      store.set(key, value);
      return "OK";
    }
    return null;
  }),
  eval: vi.fn(async (_script: string, _numKeys: number, key: string, expectedToken: string) => {
    const store = (globalThis as unknown as { __orgLockStore: Map<string, string> }).__orgLockStore;
    const current = store.get(key);
    if (current === expectedToken) {
      store.delete(key);
      return 1;
    }
    return 0;
  }),
  quit: vi.fn(),
}));

vi.mock("ioredis", () => ({
  default: vi.fn(() => redisMock),
  Redis: vi.fn(() => redisMock),
}));

(globalThis as unknown as { __orgLockStore: Map<string, string> }).__orgLockStore = redisStore;

import { withOrgLock } from "../orgLock.js";

describe("orgLock", () => {
  beforeEach(() => {
    redisStore.clear();
    redisMock.set.mockClear();
    redisMock.eval.mockClear();
  });

  it("acquires the lock and runs the handler when no other holder", async () => {
    const handler = vi.fn(async () => "result");
    const result = await withOrgLock("org-1", "ingest", handler);
    expect(result).toEqual({ acquired: true, value: "result" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("releases the lock after the handler completes so subsequent calls succeed", async () => {
    await withOrgLock("org-1", "ingest", async () => 1);
    const second = await withOrgLock("org-1", "ingest", async () => 2);
    expect(second).toEqual({ acquired: true, value: 2 });
  });

  it("returns acquired:false without running the handler when the lock is already held", async () => {
    let releaseFirst: () => void = () => {};
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstPromise = withOrgLock("org-1", "ingest", async () => {
      await firstDone;
      return "first";
    });
    // give the first call time to acquire
    await new Promise((r) => setTimeout(r, 10));

    const secondHandler = vi.fn(async () => "second");
    const secondResult = await withOrgLock("org-1", "ingest", secondHandler);

    expect(secondResult).toEqual({ acquired: false });
    expect(secondHandler).not.toHaveBeenCalled();

    releaseFirst();
    await firstPromise;
  });

  it("releases the lock even if the handler throws", async () => {
    await expect(
      withOrgLock("org-1", "ingest", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const second = await withOrgLock("org-1", "ingest", async () => "ok");
    expect(second).toEqual({ acquired: true, value: "ok" });
  });

  it("serializes two doc-pipeline calls for the same org (B5.8)", async () => {
    let releaseFirst: () => void = () => {};
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstPromise = withOrgLock("org-1", "doc-pipeline", async () => {
      await firstDone;
      return "first";
    });
    await new Promise((r) => setTimeout(r, 10));

    const secondHandler = vi.fn(async () => "second");
    const secondResult = await withOrgLock("org-1", "doc-pipeline", secondHandler);

    expect(secondResult).toEqual({ acquired: false });
    expect(secondHandler).not.toHaveBeenCalled();

    releaseFirst();
    await firstPromise;
  });

  it("scopes locks separately per (orgId, scope) tuple", async () => {
    let releaseA: () => void = () => {};
    const aDone = new Promise<void>((r) => { releaseA = r; });
    const a = withOrgLock("org-1", "ingest", async () => { await aDone; return "a"; });
    await new Promise((r) => setTimeout(r, 5));

    // different scope, same org → independent
    const b = await withOrgLock("org-1", "compute", async () => "b");
    expect(b).toEqual({ acquired: true, value: "b" });

    // different org, same scope → independent
    const c = await withOrgLock("org-2", "ingest", async () => "c");
    expect(c).toEqual({ acquired: true, value: "c" });

    releaseA();
    await a;
  });
});
