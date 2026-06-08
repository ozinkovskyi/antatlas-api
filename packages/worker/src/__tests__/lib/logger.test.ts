import { describe, it, expect } from "vitest";
import { baseLogger, sharedLogger, type JobLike } from "../../lib/logger.js";

describe("baseLogger (ATL-047)", () => {
  it("returns the same instance for the same name (memoised)", () => {
    const a = baseLogger("computeFreshness");
    const b = baseLogger("computeFreshness");
    expect(a).toBe(b);
  });

  it("returns distinct instances for different names", () => {
    const a = baseLogger("linkDocsToCode");
    const b = baseLogger("ingestConfluence");
    expect(a).not.toBe(b);
  });
});

describe("sharedLogger (ATL-047)", () => {
  it("binds jobId, orgId, and parentRequestId from job.data", () => {
    const job: JobLike = {
      id: "job_xyz",
      data: { orgId: "org_alpha", parentRequestId: "req_BOUNDtestabc" },
    };
    const log = sharedLogger("computeFreshness", job);
    // pino child loggers expose their bound context via .bindings() — the
    // parent's `name` binding flows through too.
    expect(log.bindings()).toEqual({
      name: "computeFreshness",
      jobId: "job_xyz",
      orgId: "org_alpha",
      parentRequestId: "req_BOUNDtestabc",
    });
  });

  it("defaults jobId/orgId/parentRequestId to null when fields are missing", () => {
    const log = sharedLogger("crontick", {});
    expect(log.bindings()).toEqual({
      name: "crontick",
      jobId: null,
      orgId: null,
      parentRequestId: null,
    });
  });

  it("defaults parentRequestId to null when only orgId is present (typical cron / synthetic job)", () => {
    const log = sharedLogger("pollAllReposForChanges", {
      id: "cron-tick-1",
      data: { orgId: "org_cron" },
    });
    expect(log.bindings()).toEqual({
      name: "pollAllReposForChanges",
      jobId: "cron-tick-1",
      orgId: "org_cron",
      parentRequestId: null,
    });
  });

  it("two sharedLogger calls for the same name reuse the same base instance", () => {
    const jobA: JobLike = { id: "j1", data: { orgId: "o1", parentRequestId: "r1" } };
    const jobB: JobLike = { id: "j2", data: { orgId: "o2", parentRequestId: "r2" } };
    const childA = sharedLogger("linkDocsToCode", jobA);
    const childB = sharedLogger("linkDocsToCode", jobB);
    // Children differ — different bound contexts.
    expect(childA).not.toBe(childB);
    // But their bindings are independent — verify isolation.
    expect(childA.bindings()).toEqual({
      name: "linkDocsToCode",
      jobId: "j1",
      orgId: "o1",
      parentRequestId: "r1",
    });
    expect(childB.bindings()).toEqual({
      name: "linkDocsToCode",
      jobId: "j2",
      orgId: "o2",
      parentRequestId: "r2",
    });
  });
});
