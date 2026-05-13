// G1 — Production proposal sampler. Read-only.
//
// Outputs a CSV of every proposal in a terminal state (`applied`,
// `dismissed`, `superseded`) over the last N days. The CSV columns are
// safe to share with reviewers — they contain proposal IDs, model
// versions, and reject categories, but NO body content (drafted or
// otherwise). The G2 enablement decision uses this output.
//
// Usage:
//   node --env-file=.env --loader tsx scripts/sample-prod-proposals.ts \
//        [--days 30] [--out /tmp/proposals.csv]
//
// Hard guarantees:
//   • No SELECT on draftBody. The query column-list is enumerated, not *.
//   • No write operations — only `findMany`.
//   • Connection is closed at exit even on errors.

import { PrismaClient } from "@prisma/client";
import { writeFileSync } from "node:fs";

const DEFAULT_DAYS = 30;
const DEFAULT_OUT = "./proposals-sample.csv";

interface Args {
  days: number;
  out: string;
}

function parseArgs(argv: string[]): Args {
  let days = DEFAULT_DAYS;
  let out = DEFAULT_OUT;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--days" && argv[i + 1]) {
      days = Number(argv[i + 1]);
      i++;
    } else if (a === "--out" && argv[i + 1]) {
      out = argv[i + 1]!;
      i++;
    }
  }
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(`--days must be a positive integer (got ${days})`);
  }
  return { days, out };
}

interface SampleRow {
  proposalId: string;
  orgId: string;
  triggeringState: string;
  status: string;
  draftModel: string | null;
  draftError: string | null;
  applyError: string | null;
  dismissedCategory: string | null;
  draftedAt: string | null;
  appliedAt: string | null;
  createdAt: string;
}

const CSV_COLUMNS: Array<keyof SampleRow> = [
  "proposalId",
  "orgId",
  "triggeringState",
  "status",
  "draftModel",
  "draftError",
  "applyError",
  "dismissedCategory",
  "draftedAt",
  "appliedAt",
  "createdAt",
];

function csvCell(v: string | null): string {
  if (v === null) return "";
  const escaped = v.replace(/"/g, '""');
  return /[",\n]/.test(escaped) ? `"${escaped}"` : escaped;
}

function rowsToCsv(rows: SampleRow[]): string {
  const header = CSV_COLUMNS.join(",");
  const body = rows
    .map((r) => CSV_COLUMNS.map((c) => csvCell(r[c] as string | null)).join(","))
    .join("\n");
  return `${header}\n${body}\n`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const since = new Date(Date.now() - args.days * 24 * 60 * 60 * 1000);

  const prisma = new PrismaClient();
  try {
    // Note the explicit `select` — NEVER `*`, NEVER `draftBody`. The
    // schema gate test enforces draftBody stays out of new selects;
    // this script is the operator-facing twin of that rule.
    const proposals = await prisma.docUpdateProposal.findMany({
      where: {
        createdAt: { gte: since },
        status: { in: ["applied", "dismissed", "superseded"] },
      },
      select: {
        id: true,
        orgId: true,
        triggeringState: true,
        status: true,
        draftModel: true,
        draftError: true,
        applyError: true,
        dismissedCategory: true,
        draftedAt: true,
        appliedAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    });

    const rows: SampleRow[] = proposals.map((p) => ({
      proposalId: p.id,
      orgId: p.orgId,
      triggeringState: p.triggeringState,
      status: p.status,
      draftModel: p.draftModel,
      draftError: p.draftError,
      applyError: p.applyError,
      dismissedCategory: p.dismissedCategory,
      draftedAt: p.draftedAt ? p.draftedAt.toISOString() : null,
      appliedAt: p.appliedAt ? p.appliedAt.toISOString() : null,
      createdAt: p.createdAt.toISOString(),
    }));

    writeFileSync(args.out, rowsToCsv(rows), "utf8");

    const summary = summarize(rows);
    process.stdout.write(
      `Sampled ${rows.length} proposals from the last ${args.days} days.\n` +
        `  applied:    ${summary.applied}\n` +
        `  dismissed:  ${summary.dismissed}\n` +
        `  superseded: ${summary.superseded}\n` +
        `  written to ${args.out}\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

export function summarize(rows: SampleRow[]): {
  applied: number;
  dismissed: number;
  superseded: number;
} {
  const acc = { applied: 0, dismissed: 0, superseded: 0 };
  for (const r of rows) {
    if (r.status === "applied") acc.applied++;
    else if (r.status === "dismissed") acc.dismissed++;
    else if (r.status === "superseded") acc.superseded++;
  }
  return acc;
}

// Export csv helpers for unit testing without firing a DB connection.
export { rowsToCsv, csvCell, CSV_COLUMNS, type SampleRow };

// Only run main when invoked as a script (not when imported by tests).
const invokedAsScript =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("sample-prod-proposals.ts");
if (invokedAsScript) {
  main().catch((err) => {
    process.stderr.write(`Sampler failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
