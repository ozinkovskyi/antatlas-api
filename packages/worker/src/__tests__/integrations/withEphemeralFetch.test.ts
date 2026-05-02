import { vi, describe, it, expect, beforeEach } from "vitest";

const mockCreate = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "audit-1" }));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => ({
    sourceFetchAudit: { create: mockCreate },
  })),
}));

import { withEphemeralFetch } from "../../integrations/withEphemeralFetch.js";

const baseCtx = {
  orgId: "org-1",
  jobId: "job-abc",
  jobName: "test-job",
  provider: "github" as const,
  resource: "src/index.ts",
};

describe("withEphemeralFetch", () => {
  beforeEach(() => {
    mockCreate.mockClear();
  });

  it("runs fetcher → processor and returns processor result", async () => {
    const out = await withEphemeralFetch(
      baseCtx,
      async () => "hello world",
      (raw) => raw.length,
    );
    expect(out).toBe(11);
  });

  it("writes one SourceFetchAudit row with bytes/duration/result on success", async () => {
    await withEphemeralFetch(
      baseCtx,
      async () => "abc",
      (raw) => raw.toUpperCase(),
    );

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const args = mockCreate.mock.calls[0]![0] as { data: Record<string, unknown> };
    expect(args.data.orgId).toBe("org-1");
    expect(args.data.jobId).toBe("job-abc");
    expect(args.data.jobName).toBe("test-job");
    expect(args.data.provider).toBe("github");
    expect(args.data.resource).toBe("src/index.ts");
    expect(args.data.result).toBe("ok");
    expect(args.data.bytes).toBe(3);
    expect(args.data.errorMessage).toBeNull();
    expect(typeof args.data.durationMs).toBe("number");
    expect(args.data.retainedUntil).toBeNull();
  });

  it("records result=empty when fetched content has zero bytes", async () => {
    await withEphemeralFetch(
      baseCtx,
      async () => "",
      (raw) => raw,
    );
    const args = mockCreate.mock.calls[0]![0] as { data: { result: string; bytes: number } };
    expect(args.data.result).toBe("empty");
    expect(args.data.bytes).toBe(0);
  });

  it("records result=empty when fetched content is null", async () => {
    await withEphemeralFetch(
      baseCtx,
      async () => null,
      (raw) => raw,
    );
    const args = mockCreate.mock.calls[0]![0] as { data: { result: string; bytes: number } };
    expect(args.data.result).toBe("empty");
    expect(args.data.bytes).toBe(0);
  });

  it("records result=error and errorMessage when fetcher throws, then re-throws", async () => {
    await expect(
      withEphemeralFetch(
        baseCtx,
        async () => {
          throw new Error("github 503");
        },
        (raw) => raw,
      ),
    ).rejects.toThrow("github 503");

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const args = mockCreate.mock.calls[0]![0] as { data: { result: string; errorMessage: string; bytes: number } };
    expect(args.data.result).toBe("error");
    expect(args.data.errorMessage).toBe("github 503");
    expect(args.data.bytes).toBe(0);
  });

  it("records result=error when processor throws (after fetch succeeded), then re-throws", async () => {
    await expect(
      withEphemeralFetch(
        baseCtx,
        async () => "raw content",
        () => {
          throw new Error("parser blew up");
        },
      ),
    ).rejects.toThrow("parser blew up");

    expect(mockCreate).toHaveBeenCalledTimes(1);
    const args = mockCreate.mock.calls[0]![0] as { data: { result: string; errorMessage: string; bytes: number } };
    expect(args.data.result).toBe("error");
    expect(args.data.errorMessage).toBe("parser blew up");
    expect(args.data.bytes).toBe(11);
  });

  it("does not throw when audit-write itself fails (fetch outcome must not be masked)", async () => {
    mockCreate.mockRejectedValueOnce(new Error("DB down"));

    const out = await withEphemeralFetch(
      baseCtx,
      async () => "ok",
      (raw) => raw,
    );

    expect(out).toBe("ok");
  });

  it("counts bytes correctly for Buffer payloads", async () => {
    await withEphemeralFetch(
      baseCtx,
      async () => Buffer.from([1, 2, 3, 4, 5]),
      (raw) => raw.length,
    );
    const args = mockCreate.mock.calls[0]![0] as { data: { bytes: number; result: string } };
    expect(args.data.bytes).toBe(5);
    expect(args.data.result).toBe("ok");
  });
});
