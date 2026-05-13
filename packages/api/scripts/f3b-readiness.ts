// G2 — F3b enablement readiness check. Read-only.
//
// Prints GO/NO-GO for the three criteria documented in
// docs/runbooks/f3b-enablement.md and exits 0 (GO) or 1 (NO-GO).
//
// Usage:
//   node --env-file=.env --loader tsx packages/api/scripts/f3b-readiness.ts \
//        [--days 30] [--accept-rate-threshold 0.65] [--validation-failure-threshold 0.10]
//
// Criteria:
//   1. Accept-rate ≥ threshold (default 0.65) over the last N days.
//   2. Validation-failure rate ≤ threshold (default 0.10) — estimated as
//      `dismissed with draftError='invalid-output' / total terminal`. Move
//      to a real drafter.run log counter post-pilot.
//   3. Outage check is currently informational only — automated outage
//      detection requires a metrics pipeline. The runbook documents the
//      manual outage check.

import { PrismaClient } from "@prisma/client";

const DEFAULT_DAYS = 30;
const DEFAULT_ACCEPT_RATE = 0.65;
const DEFAULT_VALIDATION_FAILURE_RATE = 0.10;

interface Args {
  days: number;
  acceptRateThreshold: number;
  validationFailureThreshold: number;
}

export function parseArgs(argv: string[]): Args {
  let days = DEFAULT_DAYS;
  let acceptRateThreshold = DEFAULT_ACCEPT_RATE;
  let validationFailureThreshold = DEFAULT_VALIDATION_FAILURE_RATE;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--days" && argv[i + 1]) {
      days = Number(argv[i + 1]);
      i++;
    } else if (a === "--accept-rate-threshold" && argv[i + 1]) {
      acceptRateThreshold = Number(argv[i + 1]);
      i++;
    } else if (a === "--validation-failure-threshold" && argv[i + 1]) {
      validationFailureThreshold = Number(argv[i + 1]);
      i++;
    }
  }
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(`--days must be a positive integer (got ${days})`);
  }
  if (acceptRateThreshold < 0 || acceptRateThreshold > 1) {
    throw new Error(`--accept-rate-threshold must be in [0,1] (got ${acceptRateThreshold})`);
  }
  if (validationFailureThreshold < 0 || validationFailureThreshold > 1) {
    throw new Error(
      `--validation-failure-threshold must be in [0,1] (got ${validationFailureThreshold})`,
    );
  }
  return { days, acceptRateThreshold, validationFailureThreshold };
}

// Pure scoring functions — exported so tests can pin the math without
// firing a DB connection.
export interface TerminalProposalRow {
  status: "applied" | "dismissed" | "superseded";
  dismissedCategory: string | null;
  draftError: string | null;
}

export interface CriteriaInputs {
  total: number;
  applied: number;
  dismissedRejected: number;
  dismissedAcceptedWithEdits: number;
  invalidOutputAbstains: number;
  totalDraftRuns: number;
}

export function summarizeForCriteria(rows: TerminalProposalRow[]): CriteriaInputs {
  let applied = 0;
  let dismissedRejected = 0;
  let dismissedAcceptedWithEdits = 0;
  let invalidOutputAbstains = 0;
  for (const r of rows) {
    if (r.status === "applied") applied++;
    // E3-aligned: structured reject categories map to grading buckets.
    // "wrong-scope" / "low-confidence" → reviewer treated the draft as
    // mostly-right but needing edits. "out-of-date" / "other" → reject.
    if (r.status === "dismissed") {
      if (r.dismissedCategory === "wrong-scope" || r.dismissedCategory === "low-confidence") {
        dismissedAcceptedWithEdits++;
      } else {
        dismissedRejected++;
      }
    }
    if (r.draftError === "invalid-output") invalidOutputAbstains++;
  }
  // Validation-failure denominator = total terminal rows (proxy for total
  // drafter runs). Real implementation should pull from drafter.run logs.
  return {
    total: rows.length,
    applied,
    dismissedRejected,
    dismissedAcceptedWithEdits,
    invalidOutputAbstains,
    totalDraftRuns: rows.length,
  };
}

export function computeAcceptRate(c: CriteriaInputs): number {
  const numerator = c.applied + c.dismissedAcceptedWithEdits;
  const denominator = c.applied + c.dismissedAcceptedWithEdits + c.dismissedRejected;
  return denominator === 0 ? 0 : numerator / denominator;
}

export function computeValidationFailureRate(c: CriteriaInputs): number {
  return c.totalDraftRuns === 0 ? 0 : c.invalidOutputAbstains / c.totalDraftRuns;
}

export interface Verdict {
  go: boolean;
  acceptRate: number;
  acceptRateGo: boolean;
  validationFailureRate: number;
  validationFailureGo: boolean;
}

export function evaluateCriteria(c: CriteriaInputs, args: Args): Verdict {
  const acceptRate = computeAcceptRate(c);
  const validationFailureRate = computeValidationFailureRate(c);
  const acceptRateGo = c.total > 0 && acceptRate >= args.acceptRateThreshold;
  const validationFailureGo =
    c.totalDraftRuns > 0 && validationFailureRate <= args.validationFailureThreshold;
  return {
    go: acceptRateGo && validationFailureGo,
    acceptRate,
    acceptRateGo,
    validationFailureRate,
    validationFailureGo,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const since = new Date(Date.now() - args.days * 24 * 60 * 60 * 1000);

  const prisma = new PrismaClient();
  try {
    const proposals = await prisma.docUpdateProposal.findMany({
      where: {
        createdAt: { gte: since },
        status: { in: ["applied", "dismissed", "superseded"] },
      },
      select: { status: true, dismissedCategory: true, draftError: true },
    });

    const rows: TerminalProposalRow[] = proposals.map((p) => ({
      status: p.status as "applied" | "dismissed" | "superseded",
      dismissedCategory: p.dismissedCategory,
      draftError: p.draftError,
    }));

    const criteria = summarizeForCriteria(rows);
    const verdict = evaluateCriteria(criteria, args);

    const lines = [
      `F3b readiness check — ${args.days}-day window since ${since.toISOString()}`,
      ``,
      `  Total terminal proposals:        ${criteria.total}`,
      `    applied:                       ${criteria.applied}`,
      `    dismissed (rejected):          ${criteria.dismissedRejected}`,
      `    dismissed (accept-with-edits): ${criteria.dismissedAcceptedWithEdits}`,
      `    invalid-output abstains:       ${criteria.invalidOutputAbstains}`,
      ``,
      `  Accept rate:                     ${verdict.acceptRate.toFixed(3)} (threshold ≥ ${args.acceptRateThreshold})  ${verdict.acceptRateGo ? "GO" : "NO-GO"}`,
      `  Validation failure rate:         ${verdict.validationFailureRate.toFixed(3)} (threshold ≤ ${args.validationFailureThreshold})  ${verdict.validationFailureGo ? "GO" : "NO-GO"}`,
      `  Outage check:                    [manual] — see f3b-enablement.md`,
      ``,
      `  Verdict: ${verdict.go ? "GO" : "NO-GO"}`,
      ``,
    ];
    process.stdout.write(lines.join("\n"));
    process.exit(verdict.go ? 0 : 1);
  } finally {
    await prisma.$disconnect();
  }
}

const invokedAsScript = process.argv[1]?.endsWith("f3b-readiness.ts");
if (invokedAsScript) {
  main().catch((err) => {
    process.stderr.write(
      `Readiness check failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(2);
  });
}
