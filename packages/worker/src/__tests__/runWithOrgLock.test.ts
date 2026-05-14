import { vi, describe, it, expect, beforeEach } from "vitest";
import type { Job, Queue } from "bullmq";

const withOrgLockMock = vi.hoisted(() => vi.fn());

vi.mock("../orgLock.js", () => ({
  withOrgLock: withOrgLockMock,
}));

import {
  runWithOrgLock,
  MAX_LOCK_BUSY_RETRIES,
  DOC_PIPELINE_SCOPE,
  PROPOSAL_PIPELINE_SCOPE,
} from "../runWithOrgLock.js";

function fakeJob(overrides: Partial<Job<{ orgId?: string; _lockBusyRetries?: number }>> = {}): Job<{ orgId?: string; _lockBusyRetries?: number }> {
  return {
    id: "job-1",
    name: "ingest-confluence",
    queueName: "confluence-ingestion",
    data: { orgId: "org-1" },
    ...overrides,
  } as Job<{ orgId?: string; _lockBusyRetries?: number }>;
}

function fakeQueue(): Queue {
  return { add: vi.fn().mockResolvedValue(undefined) } as unknown as Queue;
}

describe("runWithOrgLock — B5.8 lock-busy retry", () => {
  beforeEach(() => {
    withOrgLockMock.mockReset();
  });

  it("runs the handler directly when no orgId is present", async () => {
    const handler = vi.fn(async () => "ok");
    const job = fakeJob({ data: {} });
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: {} },
      handler,
    );
    expect(result).toBe("ok");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(withOrgLockMock).not.toHaveBeenCalled();
  });

  it("returns the handler value when the lock is acquired", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: true, value: 42 });
    const handler = vi.fn();
    const job = fakeJob();
    const queue = fakeQueue();
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue } },
      handler,
    );
    expect(result).toBe(42);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("re-enqueues with 5s delay when the lock is busy (instead of silently dropping)", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const handler = vi.fn();
    const job = fakeJob();
    const queue = fakeQueue();
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue } },
      handler,
    );
    expect(result).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledWith(
      "ingest-confluence",
      { orgId: "org-1", _lockBusyRetries: 1 },
      { delay: 5000 },
    );
  });

  it("increments the retry counter on each re-enqueue", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const job = fakeJob({ data: { orgId: "org-1", _lockBusyRetries: 4 } });
    const queue = fakeQueue();
    await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue } },
      vi.fn(),
    );
    expect(queue.add).toHaveBeenCalledWith(
      "ingest-confluence",
      expect.objectContaining({ _lockBusyRetries: 5 }),
      { delay: 5000 },
    );
  });

  it("drops the job (no re-enqueue) once retries exceed MAX_LOCK_BUSY_RETRIES", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const job = fakeJob({ data: { orgId: "org-1", _lockBusyRetries: MAX_LOCK_BUSY_RETRIES } });
    const queue = fakeQueue();
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue } },
      vi.fn(),
    );
    expect(result).toBeUndefined();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("drops the job (no re-enqueue) when the queue isn't mapped", async () => {
    withOrgLockMock.mockResolvedValueOnce({ acquired: false });
    const job = fakeJob({ queueName: "unmapped-queue" });
    const queue = fakeQueue();
    const result = await runWithOrgLock(
      { scope: "doc-pipeline", job, queueByName: { "confluence-ingestion": queue } },
      vi.fn(),
    );
    expect(result).toBeUndefined();
    expect(queue.add).not.toHaveBeenCalled();
  });
});

// Contract pin for the 2026-05-14 P0 fix: the drafter ran under
// DOC_PIPELINE_SCOPE before this change, which let a 3-8min Claude call
// block ingest/link/compute and silently drop the refresh job after the
// 12-retry exhaust window. Splitting drafter+writeback into their own
// scope is the unblocker. If a future refactor collapses them back, this
// regression test fires.
describe("scope constants", () => {
  it("drafter scope is distinct from refresh-chain scope (P0 2026-05-14 split)", () => {
    expect(PROPOSAL_PIPELINE_SCOPE).not.toBe(DOC_PIPELINE_SCOPE);
    expect(PROPOSAL_PIPELINE_SCOPE).toBe("proposal-pipeline");
    expect(DOC_PIPELINE_SCOPE).toBe("doc-pipeline");
  });
});
