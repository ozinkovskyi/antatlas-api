import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Job } from "bullmq";

const finishMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/refreshLifecycle.js", () => ({
  refreshLifecycle: { finish: finishMock },
}));

import { wrapWithLifecycle } from "../../lib/wrapWithLifecycle.js";

function makeJob<T>(data: T): Job<T> {
  return { data } as unknown as Job<T>;
}

describe("wrapWithLifecycle (ATL-057)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("runs the handler and returns its result on success", async () => {
    const result = await wrapWithLifecycle(makeJob({ syncJobId: "sj-1" }), async () => "ok");
    expect(result).toBe("ok");
    expect(finishMock).not.toHaveBeenCalled();
  });

  it("calls refreshLifecycle.finish(failed, msg) on thrown exception then rethrows", async () => {
    finishMock.mockResolvedValue(undefined);
    await expect(
      wrapWithLifecycle(makeJob({ syncJobId: "sj-1" }), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(finishMock).toHaveBeenCalledWith("sj-1", "failed", "boom");
  });

  it("uses parentSyncJobId as fallback when syncJobId is absent", async () => {
    finishMock.mockResolvedValue(undefined);
    await expect(
      wrapWithLifecycle(makeJob({ parentSyncJobId: "sj-parent" }), async () => {
        throw new Error("downstream failure");
      }),
    ).rejects.toThrow("downstream failure");
    expect(finishMock).toHaveBeenCalledWith("sj-parent", "failed", "downstream failure");
  });

  it("skips lifecycle bookkeeping for side-channel jobs (no syncJobId, no parentSyncJobId)", async () => {
    // Targeted page-edit recomputes triggered by Confluence webhooks
    // carry neither field — they're not refreshes, just incremental.
    await expect(
      wrapWithLifecycle(makeJob({ orgId: "org-1" }), async () => {
        throw new Error("side-channel error");
      }),
    ).rejects.toThrow("side-channel error");
    expect(finishMock).not.toHaveBeenCalled();
  });

  it("swallows finish() errors so the primary exception still propagates", async () => {
    // If the DB is unreachable when we try to close the row, BullMQ
    // still needs to see the ORIGINAL handler error for retry/DLQ
    // semantics. The periodic reaper will sweep the row later.
    finishMock.mockRejectedValue(new Error("db down"));
    await expect(
      wrapWithLifecycle(makeJob({ syncJobId: "sj-1" }), async () => {
        throw new Error("primary failure");
      }),
    ).rejects.toThrow("primary failure");
    expect(finishMock).toHaveBeenCalledOnce();
  });

  it("preserves non-Error throws by coercing to string", async () => {
    finishMock.mockResolvedValue(undefined);
    await expect(
      wrapWithLifecycle(makeJob({ syncJobId: "sj-1" }), async () => {
        throw "weird string";
      }),
    ).rejects.toBe("weird string");
    expect(finishMock).toHaveBeenCalledWith("sj-1", "failed", "weird string");
  });
});
