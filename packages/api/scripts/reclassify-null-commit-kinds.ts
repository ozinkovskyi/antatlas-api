// Operator script — re-classify RepoChangeEvent rows whose commitKind is
// null using the P2.2 filesChanged heuristic (shipped 2026-05-14).
//
// Why this exists: events ingested BEFORE P2.2 had their commitKind
// computed from the message regex alone. Non-conventional headlines
// (e.g. "Update README", "code change in X") returned null and were
// persisted as such. P2.2's filesChanged heuristic was added to
// parseCommitKind on the path of NEW webhook ingests — but existing
// rows in the DB weren't touched.
//
// Re-classifying surfaces the difference in the live `otherPct`
// telemetry: rows that were "other" pre-fix may now correctly classify
// as docs / chore / ci / test based on the file paths they touched.
//
// Safety:
//   • Default is dry-run (--apply to actually write).
//   • Updates ONLY rows where commitKind IS NULL — never overwrites a
//     non-null value (the message regex is authoritative when it
//     matched at ingest time).
//   • Reads ChangedFileSignal.filePath for the same event — the same
//     source of truth ingest uses.
//
// Usage:
//   node --env-file=../../.env --import tsx scripts/reclassify-null-commit-kinds.ts
//   node --env-file=../../.env --import tsx scripts/reclassify-null-commit-kinds.ts --apply

import { PrismaClient } from "@prisma/client";
import { parseCommitKind } from "@antatlas/shared";

const APPLY = process.argv.includes("--apply");

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    const events = await prisma.repoChangeEvent.findMany({
      where: { commitKind: null },
      select: {
        id: true,
        commitSha: true,
        commitHeadline: true,
        fileSignals: { select: { filePath: true } },
      },
    });

    console.log(`Found ${events.length} RepoChangeEvent rows with commitKind=null`);

    const byKind = new Map<string, number>();
    let inferred = 0;
    let stillNull = 0;
    const updates: Array<{ id: string; commitKind: string }> = [];

    for (const ev of events) {
      const filePaths = ev.fileSignals.map((f) => f.filePath);
      const kind = parseCommitKind(ev.commitHeadline, filePaths);
      if (kind === null) {
        stillNull++;
        continue;
      }
      inferred++;
      byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
      updates.push({ id: ev.id, commitKind: kind });
    }

    console.log("\nReclassification breakdown:");
    console.log(`  inferred (heuristic fired):  ${inferred}`);
    console.log(`  still null (no signal):      ${stillNull}`);
    console.log("\nBy kind:");
    for (const [kind, count] of [...byKind.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${kind.padEnd(10)} ${count}`);
    }

    if (!APPLY) {
      console.log("\nDRY RUN — no rows written. Re-run with --apply to persist.");
      return;
    }

    console.log(`\nApplying ${updates.length} updates...`);
    let written = 0;
    for (const u of updates) {
      await prisma.repoChangeEvent.update({
        where: { id: u.id },
        data: { commitKind: u.commitKind },
      });
      written++;
      if (written % 50 === 0) {
        console.log(`  ${written}/${updates.length}`);
      }
    }
    console.log(`\nDone. Updated ${written} rows.`);
  } finally {
    await prisma.$disconnect();
  }
}

// Run only when invoked directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
