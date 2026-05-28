import { describe, it, expect, vi } from "vitest";
import { Prisma } from "@prisma/client";

import { PrismaUsageRecorder, NoOpRecorder } from "../integrations/metered.js";

function makeMockPrisma(overrides: Partial<{
  aiUsageEventCreate: ReturnType<typeof vi.fn>;
  orgUsageCounterUpsert: ReturnType<typeof vi.fn>;
}> = {}) {
  const aiUsageEventCreate =
    overrides.aiUsageEventCreate ?? vi.fn().mockResolvedValue({});
  const orgUsageCounterUpsert =
    overrides.orgUsageCounterUpsert ?? vi.fn().mockResolvedValue({});

  const tx = {
    aiUsageEvent: { create: aiUsageEventCreate },
    orgUsageCounter: { upsert: orgUsageCounterUpsert },
  };
  const prisma = {
    $transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(tx)),
  };
  return { prisma, tx, aiUsageEventCreate, orgUsageCounterUpsert };
}

const baseArgs = {
  orgId: "org-1",
  role: "linker",
  model: "claude-haiku-4-5-20251001",
  usage: { inputTokens: 1000, outputTokens: 200 },
  anthropicMessageId: "msg_abc123",
  jobId: "job-1",
};

describe("PrismaUsageRecorder", () => {
  it("checkQuota is a no-op in Commit 2 (enforcement deferred)", async () => {
    const { prisma } = makeMockPrisma();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const recorder = new PrismaUsageRecorder(prisma as any);
    await expect(recorder.checkQuota("org-x")).resolves.toBeUndefined();
  });

  it("writes AiUsageEvent + counter upsert atomically with computed cost", async () => {
    const { prisma, aiUsageEventCreate, orgUsageCounterUpsert } = makeMockPrisma();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const recorder = new PrismaUsageRecorder(prisma as any);

    await recorder.recordCall(baseArgs);

    expect(aiUsageEventCreate).toHaveBeenCalledTimes(1);
    const eventCall = aiUsageEventCreate.mock.calls[0]?.[0];
    expect(eventCall.data).toMatchObject({
      orgId: "org-1",
      role: "linker",
      model: "claude-haiku-4-5-20251001",
      inputTokens: 1000,
      outputTokens: 200,
      anthropicMessageId: "msg_abc123",
      jobId: "job-1",
    });
    // 1000 × $1/M + 200 × $5/M = 1000 + 1000 = 2000 micros
    expect(eventCall.data.usdCostMicros).toBe(2000);

    expect(orgUsageCounterUpsert).toHaveBeenCalledTimes(1);
    const counterCall = orgUsageCounterUpsert.mock.calls[0]?.[0];
    expect(counterCall.update.totalTokens).toEqual({ increment: 1200 });
    expect(counterCall.update.totalCostMicros).toEqual({ increment: 2000 });
    expect(counterCall.update.callCount).toEqual({ increment: 1 });
    expect(counterCall.create).toMatchObject({
      orgId: "org-1",
      totalTokens: 1200,
      totalCostMicros: 2000,
      callCount: 1,
    });
  });

  it("swallows P2002 conflicts on anthropicMessageId (retry idempotency)", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError(
      "Unique constraint failed",
      { code: "P2002", clientVersion: "test", meta: { target: ["anthropicMessageId"] } },
    );
    const { prisma } = makeMockPrisma({
      aiUsageEventCreate: vi.fn().mockRejectedValue(conflict),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const recorder = new PrismaUsageRecorder(prisma as any);

    await expect(recorder.recordCall(baseArgs)).resolves.toBeUndefined();
  });

  it("RE-THROWS P2002 conflicts on other columns (not the idempotency key)", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError(
      "Unique constraint failed",
      { code: "P2002", clientVersion: "test", meta: { target: ["someOtherCol"] } },
    );
    const { prisma } = makeMockPrisma({
      aiUsageEventCreate: vi.fn().mockRejectedValue(conflict),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const recorder = new PrismaUsageRecorder(prisma as any);

    await expect(recorder.recordCall(baseArgs)).rejects.toThrow();
  });

  it("re-throws when anthropicMessageId is null (no dedup possible)", async () => {
    const conflict = new Prisma.PrismaClientKnownRequestError(
      "Unique constraint failed",
      { code: "P2002", clientVersion: "test", meta: { target: ["anthropicMessageId"] } },
    );
    const { prisma } = makeMockPrisma({
      aiUsageEventCreate: vi.fn().mockRejectedValue(conflict),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const recorder = new PrismaUsageRecorder(prisma as any);

    await expect(
      recorder.recordCall({ ...baseArgs, anthropicMessageId: null }),
    ).rejects.toThrow();
  });

  it("re-throws non-Prisma errors unchanged", async () => {
    const { prisma } = makeMockPrisma({
      aiUsageEventCreate: vi.fn().mockRejectedValue(new Error("boom")),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const recorder = new PrismaUsageRecorder(prisma as any);

    await expect(recorder.recordCall(baseArgs)).rejects.toThrow("boom");
  });

  it("handles drafter-style call (Sonnet, large input + medium output)", async () => {
    const { prisma, aiUsageEventCreate } = makeMockPrisma();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const recorder = new PrismaUsageRecorder(prisma as any);

    await recorder.recordCall({
      ...baseArgs,
      role: "drafter",
      model: "claude-sonnet-4-6",
      usage: { inputTokens: 3500, outputTokens: 800 },
      anthropicMessageId: null,
    });

    // 3500 × $3/M + 800 × $15/M = 10500 + 12000 = 22500 micros = $0.0225
    const eventCall = aiUsageEventCreate.mock.calls[0]?.[0];
    expect(eventCall.data.usdCostMicros).toBe(22_500);
  });
});

describe("NoOpRecorder", () => {
  it("checkQuota and recordCall are both no-ops", async () => {
    const recorder = new NoOpRecorder();
    await expect(recorder.checkQuota("x")).resolves.toBeUndefined();
    await expect(
      recorder.recordCall({
        orgId: "x",
        role: "linker",
        model: "claude-haiku-4-5-20251001",
        usage: {},
        anthropicMessageId: null,
      }),
    ).resolves.toBeUndefined();
  });
});
