// AI usage accounting at the LLM seam.
//
// Wraps every Claude call to (a) check the org's monthly quota and
// (b) record a per-call AiUsageEvent + atomic OrgUsageCounter increment.
//
// Shipped in Commit 2 in **shadow mode**: `recordCall` writes data,
// `checkQuota` is a no-op. The follow-up enforcement PR flips
// `checkQuota` to throw `QuotaExceededError` (defined here now for type
// stability so the catch-sites can already be wired).
//
// Idempotency: when Anthropic's response carries an `id`, we store it
// on `AiUsageEvent.anthropicMessageId` (UNIQUE). A retried BullMQ job
// hitting the same Anthropic response is detected via P2002 and treated
// as a no-op — same row stays, counter does NOT double-increment.

import { Prisma, type PrismaClient } from "@prisma/client";
import {
  computeCostMicros,
  getCurrentPeriodStart,
  totalTokens,
  type ClaudeUsage,
} from "@antatlas/shared";

export interface RecordCallArgs {
  orgId: string;
  role: string;
  model: string;
  usage: ClaudeUsage;
  anthropicMessageId: string | null;
  jobId?: string;
}

export class QuotaExceededError extends Error {
  constructor(
    public readonly orgId: string,
    public readonly used: number,
    public readonly quota: number,
    public readonly hardCap: number,
  ) {
    super(
      `Quota exceeded for org ${orgId}: used=${used}, quota=${quota}, hardCap=${hardCap}`,
    );
    this.name = "QuotaExceededError";
  }
}

export interface UsageRecorder {
  /** Throws QuotaExceededError when blocked. NO-OP in Commit 2 (shadow);
   *  the enforcement PR adds the actual gate.  */
  checkQuota(orgId: string): Promise<void>;
  /** Writes AiUsageEvent + increments OrgUsageCounter atomically.
   *  Idempotent on `anthropicMessageId` when provided. */
  recordCall(args: RecordCallArgs): Promise<void>;
}

function isAnthropicMessageIdConflict(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === "P2002" &&
    Array.isArray((err.meta as { target?: unknown })?.target) &&
    ((err.meta as { target: string[] }).target).includes("anthropicMessageId")
  );
}

export class PrismaUsageRecorder implements UsageRecorder {
  constructor(private readonly prisma: PrismaClient) {}

  async checkQuota(_orgId: string): Promise<void> {
    // Phase-2 enforcement deferred. See plan §"Deferred to follow-up PR".
  }

  async recordCall(args: RecordCallArgs): Promise<void> {
    const usdCostMicros = computeCostMicros(args.model, args.usage);
    const tokens = totalTokens(args.usage);
    const periodStart = getCurrentPeriodStart(new Date());

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.aiUsageEvent.create({
          data: {
            orgId: args.orgId,
            role: args.role,
            model: args.model,
            inputTokens: args.usage.inputTokens ?? 0,
            outputTokens: args.usage.outputTokens ?? 0,
            cacheReadInputTokens: args.usage.cacheReadInputTokens ?? 0,
            cacheCreationInputTokens: args.usage.cacheCreationInputTokens ?? 0,
            usdCostMicros,
            anthropicMessageId: args.anthropicMessageId,
            jobId: args.jobId ?? null,
          },
        });
        await tx.orgUsageCounter.upsert({
          where: { orgId_periodStart: { orgId: args.orgId, periodStart } },
          create: {
            orgId: args.orgId,
            periodStart,
            totalTokens: tokens,
            totalCostMicros: usdCostMicros,
            callCount: 1,
          },
          update: {
            totalTokens: { increment: tokens },
            totalCostMicros: { increment: usdCostMicros },
            callCount: { increment: 1 },
          },
        });
      });
    } catch (err) {
      // Retry of the same Anthropic response — already accounted for.
      // Swallow so the calling job's try/catch doesn't treat this as a
      // user-visible failure. Without the id we can't dedupe, so any
      // other error propagates.
      if (args.anthropicMessageId && isAnthropicMessageIdConflict(err)) {
        return;
      }
      throw err;
    }
  }
}

/** Drop-in for tests / scripts that must not touch the DB. */
export class NoOpRecorder implements UsageRecorder {
  async checkQuota(): Promise<void> {}
  async recordCall(): Promise<void> {}
}
