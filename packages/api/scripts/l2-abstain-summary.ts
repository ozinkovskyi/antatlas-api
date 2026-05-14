// Operator script — compute L2 drafter's macro-bearing abstain rate
// AND accept rate over the last 30 days, against the pre-committed
// thresholds from the L3 re-open trigger (see
// docs/backlog/drafter-per-paragraph-mode.md).
//
// Trigger #1: sentinel-mismatch / total-macro-bearing  ≥ 25% → L3 ships
// Trigger #2: accepted / (accepted + dismissed)        < 50% → L3 ships
// Both below → close #82 as deferred with the numbers
//
// Macro-bearing detection caveat: `DocUpdateProposal.draftHadMacros`
// column doesn't exist in the schema. We approximate via a 3-way OR:
//   draftStrippedMacros=true            (L1 rewrite-and-strip happened)
//   OR draftError='macro-bearing'       (L2 abstained at the macro gate)
//   OR draftError='macro-sentinel-mismatch' (L2 sentinels broke)
// This catches both successful-rewrite and abstained paths. The
// backlog tracks the proper schema addition (~0.5d) for re-open time.
//
// Read-only. No --apply needed.

import { PrismaClient } from "@prisma/client";

const WINDOW_DAYS = 30;
const TRIGGER_ONE_PCT = 0.25;
const TRIGGER_TWO_PCT = 0.50;
const SMALL_SAMPLE_N = 10;

interface ProposalRow {
  status: string;
  appliedAt: Date | null;
  draftError: string | null;
  draftStrippedMacros: boolean | null;
  draftedAt: Date | null;
}

function isMacroBearing(p: ProposalRow): boolean {
  return (
    p.draftStrippedMacros === true ||
    p.draftError === "macro-bearing" ||
    p.draftError === "macro-sentinel-mismatch"
  );
}

function fmtPct(numerator: number, denominator: number): string {
  if (denominator === 0) return "n/a (denominator=0)";
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

function pad(n: number, width = 4): string {
  return String(n).padStart(width);
}

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    const cutoff = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);

    const proposals = await prisma.docUpdateProposal.findMany({
      where: {
        draftedAt: { gt: cutoff, not: null },
      },
      select: {
        status: true,
        appliedAt: true,
        draftError: true,
        draftStrippedMacros: true,
        draftedAt: true,
      },
    });

    const macroBearing = proposals.filter(isMacroBearing);
    const l1Stripped = macroBearing.filter((p) => p.draftStrippedMacros === true);
    const l2AbstainMacro = macroBearing.filter((p) => p.draftError === "macro-bearing");
    const l2SentinelMismatch = macroBearing.filter(
      (p) => p.draftError === "macro-sentinel-mismatch",
    );

    const accepted = macroBearing.filter(
      (p) => p.status === "applied" && p.appliedAt !== null,
    );
    const rejected = macroBearing.filter((p) => p.status === "dismissed");

    const trigOneRatio = macroBearing.length > 0 ? l2SentinelMismatch.length / macroBearing.length : 0;
    const trigTwoDenom = accepted.length + rejected.length;
    const trigTwoRatio = trigTwoDenom > 0 ? accepted.length / trigTwoDenom : 0;
    const trigOneFire = macroBearing.length > 0 && trigOneRatio >= TRIGGER_ONE_PCT;
    const trigTwoFire = trigTwoDenom > 0 && trigTwoRatio < TRIGGER_TWO_PCT;

    console.log(`L2 macro-bearing drafter telemetry (last ${WINDOW_DAYS} days)`);
    console.log(`Total drafted proposals in window: ${proposals.length}`);
    console.log();
    console.log(`Macro-bearing proposals:       ${pad(macroBearing.length)}`);
    console.log(`  - L1 stripped (drafted):     ${pad(l1Stripped.length)}     (draftStrippedMacros=true)`);
    console.log(`  - L2 abstained (macro):      ${pad(l2AbstainMacro.length)}     (draftError='macro-bearing')`);
    console.log(`  - L2 sentinel mismatch:      ${pad(l2SentinelMismatch.length)}     (draftError='macro-sentinel-mismatch')`);
    console.log();

    // Small-sample escape hatch — both triggers are unreliable below N=10.
    if (macroBearing.length < SMALL_SAMPLE_N) {
      console.log(`⚠ Small-sample warning: macro-bearing N=${macroBearing.length} < ${SMALL_SAMPLE_N}.`);
      console.log(`  Either trigger calculation would be noise at this size. Close #82 as`);
      console.log(`  "not enough data yet, re-run observer periodically." Re-evaluate when N≥${SMALL_SAMPLE_N}.`);
      console.log();
      console.log(`Final #82 verdict: INSUFFICIENT-DATA → CLOSE-DEFERRED-PROVISIONALLY`);
      return;
    }

    console.log(`Trigger #1: sentinel-mismatch rate`);
    console.log(`  ${l2SentinelMismatch.length} / ${macroBearing.length} macro-bearing = ${fmtPct(l2SentinelMismatch.length, macroBearing.length)}`);
    console.log(`  Threshold: ≥ ${TRIGGER_ONE_PCT * 100}% → L3 ships`);
    console.log(`  Decision: ${trigOneFire ? "FIRE (L3 in scope)" : "DEFER"}`);
    console.log();

    console.log(`Trigger #2: accept rate (status='applied') over (applied + dismissed)`);
    if (trigTwoDenom === 0) {
      console.log(`  0 / 0 = n/a — no macro-bearing proposals have reached a terminal state yet`);
      console.log(`  Threshold: < ${TRIGGER_TWO_PCT * 100}% → L3 ships`);
      console.log(`  Decision: DEFER (no signal)`);
    } else {
      console.log(`  ${accepted.length} / ${trigTwoDenom} = ${fmtPct(accepted.length, trigTwoDenom)}`);
      console.log(`  Threshold: < ${TRIGGER_TWO_PCT * 100}% → L3 ships`);
      console.log(`  Decision: ${trigTwoFire ? "FIRE (L3 in scope)" : "DEFER"}`);
    }
    console.log();

    const finalShip = trigOneFire || trigTwoFire;
    console.log(`Final #82 verdict: ${finalShip ? "SHIP-L3" : "CLOSE-DEFERRED"}`);

    console.log();
    console.log(`Caveats:`);
    console.log(`  • Macro-bearing detection is a 3-way OR proxy (draftHadMacros column doesn't exist).`);
    console.log(`    Backlog tracks the schema addition (~0.5d) for if/when L3 ships.`);
    console.log(`  • Window: rows with draftedAt > ${cutoff.toISOString()}`);
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
