import { decide } from "@antatlas/shared";
import { fixtures, type MatchFixture } from "./fixtures.js";

// Eval harness for the match decision engine. Runs every fixture through
// decide(), reports per-class precision/recall and per-fixture deltas, and
// exits non-zero if precision on the auto_linked class drops below
// MIN_AUTO_LINKED_PRECISION. Designed to surface a regression introduced by
// a weight tweak BEFORE it reaches prod.
//
// No database, no network — pure function evaluation. Run via:
//   pnpm --filter @antatlas/worker eval:matching

const MIN_AUTO_LINKED_PRECISION = 0.85;

interface ClassMetrics {
  tp: number;
  fp: number;
  fn: number;
}

function emptyClass(): ClassMetrics {
  return { tp: 0, fp: 0, fn: 0 };
}

function precision(m: ClassMetrics): number {
  const denom = m.tp + m.fp;
  return denom === 0 ? 1 : m.tp / denom;
}

function recall(m: ClassMetrics): number {
  const denom = m.tp + m.fn;
  return denom === 0 ? 1 : m.tp / denom;
}

interface Mismatch {
  fixture: MatchFixture;
  predictedStatus: string;
  predictedScore: number;
  predictedPrimaryRepoId?: string;
}

function main(): void {
  const metrics = new Map<string, ClassMetrics>();
  const mismatches: Mismatch[] = [];

  for (const fixture of fixtures) {
    const decision = decide(fixture.signals);
    for (const klass of [fixture.expectedStatus, decision.status]) {
      if (!metrics.has(klass)) metrics.set(klass, emptyClass());
    }
    if (decision.status === fixture.expectedStatus) {
      metrics.get(fixture.expectedStatus)!.tp += 1;
    } else {
      metrics.get(decision.status)!.fp += 1;
      metrics.get(fixture.expectedStatus)!.fn += 1;
      mismatches.push({
        fixture,
        predictedStatus: decision.status,
        predictedScore: decision.score,
        predictedPrimaryRepoId: decision.primaryRepoId,
      });
    }
    if (
      fixture.expectedPrimaryRepoId &&
      decision.primaryRepoId !== fixture.expectedPrimaryRepoId
    ) {
      mismatches.push({
        fixture,
        predictedStatus: decision.status,
        predictedScore: decision.score,
        predictedPrimaryRepoId: decision.primaryRepoId,
      });
    }
  }

  console.log("\n=== Match decision engine eval ===");
  console.log(`Fixtures: ${fixtures.length}\n`);
  console.log(
    `| class         | precision | recall | tp | fp | fn |`,
  );
  console.log(
    `| ------------- | --------- | ------ | -- | -- | -- |`,
  );
  for (const klass of ["auto_linked", "needs_review", "unmapped"]) {
    const m = metrics.get(klass) ?? emptyClass();
    console.log(
      `| ${klass.padEnd(13)} | ${precision(m).toFixed(2).padStart(9)} | ${recall(m).toFixed(2).padStart(6)} | ${String(m.tp).padStart(2)} | ${String(m.fp).padStart(2)} | ${String(m.fn).padStart(2)} |`,
    );
  }

  if (mismatches.length > 0) {
    console.log(`\nMismatches (${mismatches.length}):`);
    for (const mm of mismatches) {
      console.log(`  - ${mm.fixture.name}`);
      console.log(
        `      expected ${mm.fixture.expectedStatus}${mm.fixture.expectedPrimaryRepoId ? ` repo=${mm.fixture.expectedPrimaryRepoId}` : ""}`,
      );
      console.log(
        `      got      ${mm.predictedStatus} score=${mm.predictedScore.toFixed(1)}${mm.predictedPrimaryRepoId ? ` repo=${mm.predictedPrimaryRepoId}` : ""}`,
      );
    }
  }

  const autoLinkedPrecision = precision(metrics.get("auto_linked") ?? emptyClass());
  console.log(
    `\nGate: auto_linked precision = ${autoLinkedPrecision.toFixed(3)} (min ${MIN_AUTO_LINKED_PRECISION})`,
  );
  if (autoLinkedPrecision < MIN_AUTO_LINKED_PRECISION) {
    console.error("FAIL: auto_linked precision below threshold");
    process.exit(1);
  }
  console.log("OK\n");
}

main();
