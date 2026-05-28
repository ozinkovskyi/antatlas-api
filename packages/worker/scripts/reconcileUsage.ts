// v2 (Commit 3) — operator reconciliation report.
//
// Compares the cost we computed locally (sum of AiUsageEvent.usdCostMicros)
// against Anthropic's actual invoice for a UTC calendar month. Gates the
// follow-up enforcement PR — if observed drift exceeds 1% on any
// non-trivial period, fix `pricing.ts` BEFORE flipping checkQuota live.
//
// Read-only. No DB writes. No Anthropic API calls. Safe to re-run.
//
// Usage:
//   pnpm --filter @antatlas/worker exec tsx scripts/reconcileUsage.ts --period=2026-05
//   pnpm --filter @antatlas/worker exec tsx scripts/reconcileUsage.ts --period=2026-05 --anthropic-invoice-usd=42.18
//
// Exit codes:
//   0 — report rendered; no invoice arg OR drift within ±1%
//   1 — drift > ±1% (operator must act before enforcement ships)
//   2 — script error (bad args / DB unreachable / etc.)

import { PrismaClient } from "@prisma/client";

interface CliArgs {
  period: string;
  anthropicInvoiceUsd: number | null;
}

export interface GroupRow {
  orgId: string;
  role: string;
  model: string;
  events: number;
  tokens: number;
  costMicros: number;
}

interface OrgBreakdown {
  orgId: string;
  lines: GroupRow[];
  totalEvents: number;
  totalTokens: number;
  totalCostMicros: number;
}

export function parseArgs(argv: string[]): CliArgs {
  const out: { period?: string; anthropicInvoiceUsd: number | null } = {
    anthropicInvoiceUsd: null,
  };
  for (const a of argv.slice(2)) {
    const eq = a.indexOf("=");
    const key = eq === -1 ? a : a.slice(0, eq);
    const val = eq === -1 ? "" : a.slice(eq + 1);
    if (key === "--period") out.period = val;
    else if (key === "--anthropic-invoice-usd") out.anthropicInvoiceUsd = Number.parseFloat(val);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.period || !/^\d{4}-\d{2}$/.test(out.period)) {
    throw new Error("Required --period=YYYY-MM (e.g. --period=2026-05)");
  }
  if (out.anthropicInvoiceUsd !== null && !Number.isFinite(out.anthropicInvoiceUsd)) {
    throw new Error("--anthropic-invoice-usd must be a finite number");
  }
  return out as CliArgs;
}

export function periodBounds(period: string): { start: Date; end: Date } {
  const [yearStr, monthStr] = period.split("-");
  const year = Number.parseInt(yearStr!, 10);
  const month = Number.parseInt(monthStr!, 10);
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
  return { start, end };
}

/** Pure formatter — testable without DB. Returns the report text plus
 *  computedCostUsd + driftPct so the caller can decide on exit code. */
export function formatReport(args: {
  period: string;
  rows: GroupRow[];
  anthropicInvoiceUsd: number | null;
}): { text: string; computedCostUsd: number; driftPct: number | null } {
  const byOrg = new Map<string, OrgBreakdown>();
  for (const row of args.rows) {
    let org = byOrg.get(row.orgId);
    if (!org) {
      org = {
        orgId: row.orgId,
        lines: [],
        totalEvents: 0,
        totalTokens: 0,
        totalCostMicros: 0,
      };
      byOrg.set(row.orgId, org);
    }
    org.lines.push(row);
    org.totalEvents += row.events;
    org.totalTokens += row.tokens;
    org.totalCostMicros += row.costMicros;
  }
  const orgs = [...byOrg.values()].sort(
    (a, b) => b.totalCostMicros - a.totalCostMicros,
  );

  const grandEvents = orgs.reduce((s, o) => s + o.totalEvents, 0);
  const grandTokens = orgs.reduce((s, o) => s + o.totalTokens, 0);
  const grandCostMicros = orgs.reduce((s, o) => s + o.totalCostMicros, 0);
  const computedCostUsd = grandCostMicros / 1_000_000;

  const driftPct =
    args.anthropicInvoiceUsd !== null && args.anthropicInvoiceUsd > 0
      ? ((computedCostUsd - args.anthropicInvoiceUsd) / args.anthropicInvoiceUsd) * 100
      : null;

  const lines: string[] = [];
  lines.push(`Reconciliation report — period ${args.period} (UTC calendar month)`);
  lines.push("=".repeat(72));
  lines.push("");
  lines.push(`Organizations:        ${orgs.length}`);
  lines.push(`AiUsageEvent rows:    ${grandEvents}`);
  lines.push(`Total tokens:         ${grandTokens.toLocaleString("en-US")}`);
  lines.push(`Computed cost (est.): $${computedCostUsd.toFixed(4)}`);
  if (args.anthropicInvoiceUsd !== null) {
    lines.push(`Anthropic invoice:    $${args.anthropicInvoiceUsd.toFixed(4)}`);
    const flag =
      Math.abs(driftPct!) > 1
        ? "  [WARN: exceeds 1% — fix pricing.ts before enabling quota enforcement]"
        : "  [OK: within ±1%]";
    lines.push(`Drift vs invoice:     ${driftPct!.toFixed(2)}%${flag}`);
  }
  lines.push("");

  if (orgs.length === 0) {
    lines.push("No AiUsageEvent rows in period — nothing to reconcile.");
    return { text: lines.join("\n") + "\n", computedCostUsd, driftPct };
  }

  lines.push("Per-org breakdown (sorted by cost desc):");
  lines.push("-".repeat(72));
  for (const org of orgs) {
    lines.push(`Org ${org.orgId}`);
    lines.push(
      `  events: ${org.totalEvents}    ` +
        `tokens: ${org.totalTokens.toLocaleString("en-US")}    ` +
        `cost: $${(org.totalCostMicros / 1_000_000).toFixed(4)}`,
    );
    const sortedLines = [...org.lines].sort((a, b) => b.costMicros - a.costMicros);
    for (const ln of sortedLines) {
      const note = ln.costMicros / 1_000_000 > 5 ? "  *" : "";
      lines.push(
        `    ${ln.role.padEnd(14)} ${ln.model.padEnd(32)} ` +
          `events=${String(ln.events).padStart(5)}  ` +
          `tokens=${String(ln.tokens).padStart(10)}  ` +
          `cost=$${(ln.costMicros / 1_000_000).toFixed(4)}${note}`,
      );
    }
    lines.push("");
  }
  lines.push("(* = single line > $5 — likely worth investigating for cost-math drift)");

  return { text: lines.join("\n") + "\n", computedCostUsd, driftPct };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const { start, end } = periodBounds(args.period);

  const prisma = new PrismaClient();
  try {
    const rows = await prisma.aiUsageEvent.groupBy({
      by: ["orgId", "role", "model"],
      where: { createdAt: { gte: start, lt: end } },
      _sum: {
        inputTokens: true,
        outputTokens: true,
        cacheReadInputTokens: true,
        cacheCreationInputTokens: true,
        usdCostMicros: true,
      },
      _count: { _all: true },
    });
    const groupRows: GroupRow[] = rows.map((r) => ({
      orgId: r.orgId,
      role: r.role,
      model: r.model,
      events: r._count._all,
      tokens:
        (r._sum.inputTokens ?? 0) +
        (r._sum.outputTokens ?? 0) +
        (r._sum.cacheReadInputTokens ?? 0) +
        (r._sum.cacheCreationInputTokens ?? 0),
      costMicros: r._sum.usdCostMicros ?? 0,
    }));
    const { text, driftPct } = formatReport({
      period: args.period,
      rows: groupRows,
      anthropicInvoiceUsd: args.anthropicInvoiceUsd,
    });
    process.stdout.write(text);
    if (driftPct !== null && Math.abs(driftPct) > 1) {
      process.exit(1);
    }
  } finally {
    await prisma.$disconnect();
  }
}

const invokedAsScript = process.argv[1]?.endsWith("reconcileUsage.ts");
if (invokedAsScript) {
  main().catch((err) => {
    process.stderr.write(
      `Reconciliation failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(2);
  });
}
