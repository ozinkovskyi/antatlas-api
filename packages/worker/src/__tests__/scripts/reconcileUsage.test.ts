import { describe, it, expect } from "vitest";
import {
  formatReport,
  parseArgs,
  periodBounds,
  type GroupRow,
} from "../../../scripts/reconcileUsage.js";

const ARGV_BASE = ["node", "reconcileUsage.ts"];

describe("parseArgs", () => {
  it("requires --period in YYYY-MM format", () => {
    expect(() => parseArgs([...ARGV_BASE])).toThrow(/--period=YYYY-MM/);
    expect(() => parseArgs([...ARGV_BASE, "--period=2026"])).toThrow(/--period/);
    expect(() => parseArgs([...ARGV_BASE, "--period=2026-5"])).toThrow(/--period/);
  });

  it("accepts a valid period", () => {
    const args = parseArgs([...ARGV_BASE, "--period=2026-05"]);
    expect(args.period).toBe("2026-05");
    expect(args.anthropicInvoiceUsd).toBeNull();
  });

  it("parses --anthropic-invoice-usd as a number", () => {
    const args = parseArgs([...ARGV_BASE, "--period=2026-05", "--anthropic-invoice-usd=42.18"]);
    expect(args.anthropicInvoiceUsd).toBe(42.18);
  });

  it("rejects unknown flags", () => {
    expect(() =>
      parseArgs([...ARGV_BASE, "--period=2026-05", "--bogus=1"]),
    ).toThrow(/Unknown argument/);
  });

  it("rejects non-numeric invoice values", () => {
    expect(() =>
      parseArgs([...ARGV_BASE, "--period=2026-05", "--anthropic-invoice-usd=NaN"]),
    ).toThrow(/finite number/);
  });
});

describe("periodBounds", () => {
  it("returns first-of-month UTC for start and first-of-NEXT-month for end", () => {
    const { start, end } = periodBounds("2026-05");
    expect(start.toISOString()).toBe("2026-05-01T00:00:00.000Z");
    expect(end.toISOString()).toBe("2026-06-01T00:00:00.000Z");
  });

  it("handles year boundary (December → January)", () => {
    const { start, end } = periodBounds("2026-12");
    expect(start.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(end.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("formatReport", () => {
  it("renders an empty-period notice when no rows", () => {
    const { text, computedCostUsd, driftPct } = formatReport({
      period: "2026-05",
      rows: [],
      anthropicInvoiceUsd: null,
    });
    expect(text).toContain("No AiUsageEvent rows in period");
    expect(text).toContain("Organizations:        0");
    expect(computedCostUsd).toBe(0);
    expect(driftPct).toBeNull();
  });

  it("aggregates totals + per-org breakdown across roles + models", () => {
    const rows: GroupRow[] = [
      {
        orgId: "org-A",
        role: "linker",
        model: "claude-haiku-4-5-20251001",
        events: 3,
        tokens: 1200,
        costMicros: 3000, // $0.003
      },
      {
        orgId: "org-A",
        role: "drafter",
        model: "claude-sonnet-4-6",
        events: 2,
        tokens: 8000,
        costMicros: 45000, // $0.045
      },
      {
        orgId: "org-B",
        role: "summarizer",
        model: "claude-haiku-4-5-20251001",
        events: 1,
        tokens: 400,
        costMicros: 1500, // $0.0015
      },
    ];
    const { text, computedCostUsd } = formatReport({
      period: "2026-05",
      rows,
      anthropicInvoiceUsd: null,
    });
    // grand totals
    expect(text).toContain("Organizations:        2");
    expect(text).toContain("AiUsageEvent rows:    6");
    expect(text).toContain("Total tokens:         9,600");
    expect(text).toContain("Computed cost (est.): $0.0495"); // 3000+45000+1500 = 49500 micros = $0.0495
    expect(computedCostUsd).toBeCloseTo(0.0495, 4);
    // Org A appears before Org B (sorted by cost desc)
    expect(text.indexOf("Org org-A")).toBeLessThan(text.indexOf("Org org-B"));
  });

  it("computes drift % when invoice provided and flags > 1%", () => {
    const rows: GroupRow[] = [
      {
        orgId: "org-A",
        role: "linker",
        model: "claude-haiku-4-5-20251001",
        events: 1,
        tokens: 1000,
        costMicros: 105_000, // $0.105
      },
    ];
    const { text, driftPct } = formatReport({
      period: "2026-05",
      rows,
      anthropicInvoiceUsd: 0.1, // we computed $0.105 → +5% drift
    });
    expect(driftPct).toBeCloseTo(5.0, 1);
    expect(text).toContain("Drift vs invoice:     5.00%");
    expect(text).toContain("WARN: exceeds 1%");
  });

  it("marks drift as OK when within ±1%", () => {
    const rows: GroupRow[] = [
      {
        orgId: "org-A",
        role: "linker",
        model: "claude-haiku-4-5-20251001",
        events: 1,
        tokens: 1000,
        costMicros: 100_500, // $0.1005 vs invoice $0.10 → +0.5%
      },
    ];
    const { text, driftPct } = formatReport({
      period: "2026-05",
      rows,
      anthropicInvoiceUsd: 0.1,
    });
    expect(Math.abs(driftPct!)).toBeLessThan(1);
    expect(text).toContain("[OK: within ±1%]");
    expect(text).not.toContain("WARN: exceeds 1%");
  });

  it("flags single lines > $5 with an asterisk for drift hunt", () => {
    const rows: GroupRow[] = [
      {
        orgId: "org-A",
        role: "docgen",
        model: "claude-sonnet-4-6",
        events: 200,
        tokens: 500_000,
        costMicros: 6_000_000, // $6 — exceeds $5 threshold
      },
      {
        orgId: "org-A",
        role: "linker",
        model: "claude-haiku-4-5-20251001",
        events: 5,
        tokens: 2_000,
        costMicros: 5_000, // $0.005 — under threshold
      },
    ];
    const { text } = formatReport({
      period: "2026-05",
      rows,
      anthropicInvoiceUsd: null,
    });
    // Asterisk only on the $6 line
    const docgenLine = text.split("\n").find((l) => l.includes("docgen"))!;
    const linkerLine = text.split("\n").find((l) => l.includes("linker"))!;
    expect(docgenLine).toMatch(/\*$/);
    expect(linkerLine).not.toMatch(/\*$/);
  });

  it("returns null drift when invoice not provided", () => {
    const { driftPct, text } = formatReport({
      period: "2026-05",
      rows: [
        {
          orgId: "org-A",
          role: "linker",
          model: "claude-haiku-4-5-20251001",
          events: 1,
          tokens: 100,
          costMicros: 1000,
        },
      ],
      anthropicInvoiceUsd: null,
    });
    expect(driftPct).toBeNull();
    expect(text).not.toContain("Drift vs invoice");
  });
});
