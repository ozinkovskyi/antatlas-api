import { describe, it, expect, vi } from "vitest";
import type { Job, Queue } from "bullmq";
import { enqueue } from "../../queue/enqueue.js";
import { JOBS } from "../../constants.js";

// Lightweight fake of BullMQ Queue — captures the args `enqueue()`
// forwards and returns a fake Job so the wrapper's return type holds.
function makeFakeQueue() {
  const add = vi.fn(async (jobName: string, payload: unknown, opts?: unknown) => ({
    id: "job_fake",
    name: jobName,
    data: payload,
    opts,
  } as unknown as Job));
  return { add } as unknown as Queue;
}

describe("enqueue() — BullMQ producer wrapper (ATL-046)", () => {
  it("injects parentRequestId from request.requestId (API mode)", async () => {
    const q = makeFakeQueue();
    await enqueue(q, JOBS.COMPUTE_FRESHNESS, { orgId: "org_1" }, {
      request: { requestId: "req_APIabc12345xxx" },
    });
    expect(q.add).toHaveBeenCalledWith(JOBS.COMPUTE_FRESHNESS, {
      orgId: "org_1",
      parentRequestId: "req_APIabc12345xxx",
    });
  });

  it("inherits parentRequestId from parentJob.data (worker re-enqueue mode)", async () => {
    const q = makeFakeQueue();
    const parentJob = {
      data: { parentRequestId: "req_WORKERchain99" },
    } as unknown as Job<{ parentRequestId?: string | null }>;
    await enqueue(q, JOBS.CLASSIFY_CHANGE, { orgId: "org_2" }, { parentJob });
    expect(q.add).toHaveBeenCalledWith(JOBS.CLASSIFY_CHANGE, {
      orgId: "org_2",
      parentRequestId: "req_WORKERchain99",
    });
  });

  it("uses explicit parentRequestId when no request/parentJob provided (cron / tests)", async () => {
    const q = makeFakeQueue();
    await enqueue(q, JOBS.POLL_ALL_REPOS_FOR_CHANGES, {}, { parentRequestId: null });
    expect(q.add).toHaveBeenCalledWith(JOBS.POLL_ALL_REPOS_FOR_CHANGES, { parentRequestId: null });
  });

  it("defaults parentRequestId to null when no context provided", async () => {
    const q = makeFakeQueue();
    // Use a non-SHORT_RETENTION jobName so this test asserts only the
    // parentRequestId-injection behavior, not the retention override.
    await enqueue(q, JOBS.CLASSIFY_CHANGE, { orgId: "org_3" });
    expect(q.add).toHaveBeenCalledWith(JOBS.CLASSIFY_CHANGE, {
      orgId: "org_3",
      parentRequestId: null,
    });
  });

  it("preserves all payload keys (spread does not drop fields)", async () => {
    const q = makeFakeQueue();
    const payload = {
      orgId: "org_4",
      proposalId: "prop_xyz",
      nested: { count: 7, tags: ["a", "b"] },
      flag: true,
      n: 42,
    };
    await enqueue(q, JOBS.GENERATE_DOC_UPDATE_DRAFT, payload, {
      request: { requestId: "req_SPREADtestxyz" },
    });
    expect(q.add).toHaveBeenCalledWith(JOBS.GENERATE_DOC_UPDATE_DRAFT, {
      ...payload,
      parentRequestId: "req_SPREADtestxyz",
    });
  });

  it("forwards opts (delay, attempts, jobId, etc.) when provided", async () => {
    const q = makeFakeQueue();
    const opts = { delay: 5000, attempts: 3, jobId: "user-defined-id" };
    await enqueue(q, JOBS.COMPUTE_FRESHNESS, { orgId: "org_5" }, {
      request: { requestId: "req_OPTStestabcde" },
      opts,
    });
    expect(q.add).toHaveBeenCalledWith(
      JOBS.COMPUTE_FRESHNESS,
      { orgId: "org_5", parentRequestId: "req_OPTStestabcde" },
      opts,
    );
  });

  it("omits the opts arg entirely when ctx.opts is undefined (arity-stable mocks)", async () => {
    const q = makeFakeQueue();
    await enqueue(q, JOBS.CLASSIFY_CHANGE, { orgId: "org_arity" });
    // Asserting on the raw call args proves no `undefined` third arg slipped through.
    const lastCall = (q.add as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)!;
    expect(lastCall).toHaveLength(2);
  });

  it("precedence: request > parentJob > explicit parentRequestId", async () => {
    const q = makeFakeQueue();
    const parentJob = {
      data: { parentRequestId: "req_FROMjobxxxxx" },
    } as unknown as Job<{ parentRequestId?: string | null }>;
    await enqueue(q, JOBS.COMPUTE_FRESHNESS, { orgId: "org_6" }, {
      request: { requestId: "req_FROMrequestxx" },
      parentJob,
      parentRequestId: "req_explicit_loser",
    });
    expect(q.add).toHaveBeenCalledWith(JOBS.COMPUTE_FRESHNESS, {
      orgId: "org_6",
      parentRequestId: "req_FROMrequestxx",
    });
  });

  it("falls through request → parentJob when request is undefined", async () => {
    const q = makeFakeQueue();
    const parentJob = {
      data: { parentRequestId: "req_PARENTjobwon" },
    } as unknown as Job<{ parentRequestId?: string | null }>;
    await enqueue(q, JOBS.LINK_DOCS_TO_CODE, { orgId: "org_7" }, {
      parentJob,
      parentRequestId: "req_explicit_loser",
    });
    expect(q.add).toHaveBeenCalledWith(JOBS.LINK_DOCS_TO_CODE, {
      orgId: "org_7",
      parentRequestId: "req_PARENTjobwon",
    });
  });

  it("treats parentJob with empty data.parentRequestId as a miss and falls through to explicit", async () => {
    const q = makeFakeQueue();
    const parentJob = { data: {} } as unknown as Job<{ parentRequestId?: string | null }>;
    await enqueue(q, JOBS.COMPUTE_FRESHNESS, { orgId: "org_8" }, {
      parentJob,
      parentRequestId: "req_FALLthroughxx",
    });
    expect(q.add).toHaveBeenCalledWith(JOBS.COMPUTE_FRESHNESS, {
      orgId: "org_8",
      parentRequestId: "req_FALLthroughxx",
    });
  });
});
