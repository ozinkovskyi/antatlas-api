// Per-call Claude cost estimation, in micro-USD (1_000_000 = $1.00).
// All cost values stored on AiUsageEvent/OrgUsageCounter use this unit
// so we never carry float drift through the accounting pipeline.
//
// PRICING is a snapshot of Anthropic's public rates as of 2026-05.
// Estimated costs will diverge ±1–5% from Anthropic's invoice line
// (rounding, retried-but-not-billed requests, mid-month rate changes).
// The reconciliation script (packages/worker/scripts/reconcileUsage.ts)
// gates the enforcement PR on observed drift < 1% across two weeks of
// shadow data. Update PRICING here when Anthropic publishes new rates;
// no other code needs to change.

export interface ClaudePrice {
  inMicrosPerMTok: number;
  outMicrosPerMTok: number;
  cacheReadMicrosPerMTok: number;
  cacheWriteMicrosPerMTok: number;
}

export interface ClaudeUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export const PRICING: Record<string, ClaudePrice> = {
  "claude-sonnet-4-6": {
    inMicrosPerMTok: 3_000_000,
    outMicrosPerMTok: 15_000_000,
    cacheReadMicrosPerMTok: 300_000,
    cacheWriteMicrosPerMTok: 3_750_000,
  },
  "claude-haiku-4-5-20251001": {
    inMicrosPerMTok: 1_000_000,
    outMicrosPerMTok: 5_000_000,
    cacheReadMicrosPerMTok: 100_000,
    cacheWriteMicrosPerMTok: 1_250_000,
  },
};

// Unknown models fall back to Sonnet rates — conservative (never
// undercharge). A surprise drafter swap to Opus would log Opus calls
// at Sonnet rates until PRICING is updated, biased toward our margin.
export const FALLBACK_MODEL = "claude-sonnet-4-6";

export function computeCostMicros(model: string, usage: ClaudeUsage): number {
  const p = PRICING[model] ?? PRICING[FALLBACK_MODEL];
  const cost =
    ((usage.inputTokens ?? 0) * p.inMicrosPerMTok) / 1_000_000 +
    ((usage.outputTokens ?? 0) * p.outMicrosPerMTok) / 1_000_000 +
    ((usage.cacheReadInputTokens ?? 0) * p.cacheReadMicrosPerMTok) / 1_000_000 +
    ((usage.cacheCreationInputTokens ?? 0) * p.cacheWriteMicrosPerMTok) / 1_000_000;
  return Math.round(cost);
}

export function totalTokens(usage: ClaudeUsage): number {
  return (
    (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.cacheReadInputTokens ?? 0) +
    (usage.cacheCreationInputTokens ?? 0)
  );
}

// First instant of the current UTC calendar month. Used as the period
// anchor for OrgUsageCounter — recordCall upserts on (orgId, periodStart),
// so all calls within May 2026 land on the same row regardless of TZ.
// When per-org billing anchors are added (Stripe), replace this with
// `getCurrentPeriodStart(now, settings.billingAnchorDay)`.
export function getCurrentPeriodStart(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0),
  );
}
