import { describe, expect, it } from "vitest";
import {
  computeCostMicros,
  FALLBACK_MODEL,
  getCurrentPeriodStart,
  PRICING,
  totalTokens,
} from "../pricing.js";

describe("computeCostMicros", () => {
  it("returns 0 for empty usage", () => {
    expect(computeCostMicros("claude-sonnet-4-6", {})).toBe(0);
  });

  it("computes Sonnet 4.6 input+output at published rates", () => {
    // 1M input @ $3 + 1M output @ $15 = $18 = 18_000_000 micros
    expect(
      computeCostMicros("claude-sonnet-4-6", {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
    ).toBe(18_000_000);
  });

  it("computes Haiku 4.5 input+output at published rates", () => {
    // 1M input @ $1 + 1M output @ $5 = $6 = 6_000_000 micros
    expect(
      computeCostMicros("claude-haiku-4-5-20251001", {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
    ).toBe(6_000_000);
  });

  it("charges cache reads at the discounted rate (Sonnet)", () => {
    // 1M cache read @ $0.30 = $0.30 = 300_000 micros
    expect(
      computeCostMicros("claude-sonnet-4-6", {
        cacheReadInputTokens: 1_000_000,
      }),
    ).toBe(300_000);
  });

  it("charges cache writes at the premium rate (Sonnet)", () => {
    // 1M cache write @ $3.75 = $3.75 = 3_750_000 micros
    expect(
      computeCostMicros("claude-sonnet-4-6", {
        cacheCreationInputTokens: 1_000_000,
      }),
    ).toBe(3_750_000);
  });

  it("is monotonic in input tokens", () => {
    const c1 = computeCostMicros("claude-sonnet-4-6", { inputTokens: 100 });
    const c2 = computeCostMicros("claude-sonnet-4-6", { inputTokens: 200 });
    expect(c2).toBeGreaterThan(c1);
  });

  it("cache-read cost per token is lower than fresh input cost (Sonnet)", () => {
    const fresh = computeCostMicros("claude-sonnet-4-6", { inputTokens: 10_000 });
    const cached = computeCostMicros("claude-sonnet-4-6", {
      cacheReadInputTokens: 10_000,
    });
    expect(cached).toBeLessThan(fresh);
  });

  it("falls back to Sonnet rates for unknown models (never undercharge)", () => {
    const unknown = computeCostMicros("claude-opus-9999", {
      inputTokens: 1_000_000,
    });
    const sonnet = computeCostMicros(FALLBACK_MODEL, {
      inputTokens: 1_000_000,
    });
    expect(unknown).toBe(sonnet);
  });

  it("handles drafter-style call (Sonnet, ~3500 in / 800 out)", () => {
    // 3500 × $3 / 1M + 800 × $15 / 1M = $0.0105 + $0.012 = $0.0225 = 22500 micros
    expect(
      computeCostMicros("claude-sonnet-4-6", {
        inputTokens: 3500,
        outputTokens: 800,
      }),
    ).toBe(22_500);
  });

  it("handles linker-style call (Haiku, ~1200 in / 400 out)", () => {
    // 1200 × $1 / 1M + 400 × $5 / 1M = $0.0012 + $0.002 = $0.0032 = 3200 micros
    expect(
      computeCostMicros("claude-haiku-4-5-20251001", {
        inputTokens: 1200,
        outputTokens: 400,
      }),
    ).toBe(3200);
  });

  it("handles zero-output drafter abstain (input cost still applies)", () => {
    expect(
      computeCostMicros("claude-sonnet-4-6", {
        inputTokens: 3500,
        outputTokens: 0,
      }),
    ).toBe(10_500); // 3500 × $3 / 1M = $0.0105
  });
});

describe("totalTokens", () => {
  it("sums all four buckets", () => {
    expect(
      totalTokens({
        inputTokens: 100,
        outputTokens: 50,
        cacheReadInputTokens: 200,
        cacheCreationInputTokens: 10,
      }),
    ).toBe(360);
  });

  it("treats undefined buckets as 0", () => {
    expect(totalTokens({ inputTokens: 100 })).toBe(100);
    expect(totalTokens({})).toBe(0);
  });
});

describe("getCurrentPeriodStart", () => {
  it("returns first instant of UTC month for mid-month input", () => {
    const mid = new Date("2026-05-15T12:34:56.789Z");
    expect(getCurrentPeriodStart(mid).toISOString()).toBe("2026-05-01T00:00:00.000Z");
  });

  it("returns same month for last-second-of-month input", () => {
    const last = new Date("2026-05-31T23:59:59.999Z");
    expect(getCurrentPeriodStart(last).toISOString()).toBe("2026-05-01T00:00:00.000Z");
  });

  it("rolls to new month for first-instant-of-next-month input", () => {
    const next = new Date("2026-06-01T00:00:00.000Z");
    expect(getCurrentPeriodStart(next).toISOString()).toBe("2026-06-01T00:00:00.000Z");
  });

  it("crosses year boundary correctly", () => {
    const jan = new Date("2027-01-05T08:00:00.000Z");
    expect(getCurrentPeriodStart(jan).toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("ignores local timezone of the input Date object", () => {
    // 2026-05-01T01:30Z is still May in UTC even if local TZ thinks Apr 30.
    const d = new Date("2026-05-01T01:30:00.000Z");
    expect(getCurrentPeriodStart(d).toISOString()).toBe("2026-05-01T00:00:00.000Z");
  });
});

describe("PRICING table integrity", () => {
  it("includes the two models the worker uses by default", () => {
    expect(PRICING["claude-sonnet-4-6"]).toBeDefined();
    expect(PRICING["claude-haiku-4-5-20251001"]).toBeDefined();
  });

  it("Haiku is cheaper than Sonnet on every dimension", () => {
    const s = PRICING["claude-sonnet-4-6"]!;
    const h = PRICING["claude-haiku-4-5-20251001"]!;
    expect(h.inMicrosPerMTok).toBeLessThan(s.inMicrosPerMTok);
    expect(h.outMicrosPerMTok).toBeLessThan(s.outMicrosPerMTok);
    expect(h.cacheReadMicrosPerMTok).toBeLessThan(s.cacheReadMicrosPerMTok);
    expect(h.cacheWriteMicrosPerMTok).toBeLessThan(s.cacheWriteMicrosPerMTok);
  });

  it("cache-read is the cheapest dimension on each model", () => {
    for (const p of Object.values(PRICING)) {
      expect(p.cacheReadMicrosPerMTok).toBeLessThan(p.inMicrosPerMTok);
      expect(p.cacheReadMicrosPerMTok).toBeLessThan(p.outMicrosPerMTok);
      expect(p.cacheReadMicrosPerMTok).toBeLessThan(p.cacheWriteMicrosPerMTok);
    }
  });
});
