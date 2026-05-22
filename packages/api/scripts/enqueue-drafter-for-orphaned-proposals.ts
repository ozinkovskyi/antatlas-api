// Operator script: enqueue `generate-doc-update-draft` for every open
// DocUpdateProposal that the drafter never ran for (draftedAt + draftError
// both null). This is the bulk variant of `enqueue-drafter-retry.ts` —
// useful after lifting the historical `state === 'stale'` gate in
// computeFreshness.ts, which left every drifting-class proposal in the
// "drafter never ran" state.
//
// Usage:
//   node --env-file=../../.env --import tsx/esm \
//        scripts/enqueue-drafter-for-orphaned-proposals.ts
//   node --env-file=../../.env --import tsx/esm \
//        scripts/enqueue-drafter-for-orphaned-proposals.ts --apply
//
// Default is dry-run — prints the orphans, no Redis writes. Pass --apply
// to actually enqueue. Idempotent: re-running after --apply finds zero
// candidates because draftedAt or draftError will be set after the
// drafter runs.

import IORedis from "ioredis";
import { Queue } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { JOBS, QUEUES, type GenerateDocUpdateDraftPayload } from "@antatlas/shared";
import { config } from "../src/config.js";

/** Loose proposal row used by the pure selector. Kept abstract so tests
 *  don't depend on the Prisma row shape. */
export interface OrphanedProposalRow {
  id: string;
  orgId: string;
  status: string;
  draftedAt: Date | null;
  draftError: string | null;
  triggeringState: string;
  createdAt: Date;
  docTitle: string;
}

export interface OrphanedProposal {
  id: string;
  orgId: string;
  triggeringState: string;
  createdAt: Date;
  docTitle: string;
}

/** Pure selector: rows that need the drafter re-enqueued. A row qualifies
 *  when status === 'open' AND draftedAt is null AND draftError is null —
 *  the drafter neither succeeded nor abstained. Exported for testing. */
export function selectOrphans(rows: OrphanedProposalRow[]): OrphanedProposal[] {
  const out: OrphanedProposal[] = [];
  for (const r of rows) {
    if (r.status !== "open") continue;
    if (r.draftedAt !== null) continue;
    if (r.draftError !== null) continue;
    out.push({
      id: r.id,
      orgId: r.orgId,
      triggeringState: r.triggeringState,
      createdAt: r.createdAt,
      docTitle: r.docTitle,
    });
  }
  return out;
}

/** Human-readable summary of one orphan. Exported for testing the exact
 *  format. */
export function formatOrphan(o: OrphanedProposal): string {
  return `${o.id}  ${o.docTitle}  ${o.triggeringState}  ${o.createdAt.toISOString()}`;
}

async function main() {
  const apply = process.argv.includes("--apply");

  const prisma = new PrismaClient();
  const redis = new IORedis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    maxRetriesPerRequest: null,
  });

  try {
    const rows = await prisma.docUpdateProposal.findMany({
      where: { status: "open", draftedAt: null, draftError: null },
      select: {
        id: true,
        orgId: true,
        status: true,
        draftedAt: true,
        draftError: true,
        triggeringState: true,
        createdAt: true,
        match: {
          select: {
            docSource: {
              select: {
                confluencePage: { select: { title: true } },
              },
            },
          },
        },
      },
    });

    const populated: OrphanedProposalRow[] = rows.map((r) => ({
      id: r.id,
      orgId: r.orgId,
      status: r.status,
      draftedAt: r.draftedAt,
      draftError: r.draftError,
      triggeringState: r.triggeringState,
      createdAt: r.createdAt,
      docTitle: r.match?.docSource?.confluencePage?.title ?? "(no title)",
    }));

    const orphans = selectOrphans(populated);

    process.stdout.write(
      `Found ${orphans.length} orphaned proposal(s) — drafter never ran:\n`,
    );
    if (orphans.length === 0) {
      process.stdout.write(
        "  (none — every open proposal has been drafted or abstained)\n",
      );
      return;
    }
    for (const o of orphans) {
      process.stdout.write(`  ${formatOrphan(o)}\n`);
    }

    if (!apply) {
      process.stdout.write(
        "\n(dry-run — pass --apply to actually enqueue drafter jobs)\n",
      );
      return;
    }

    const queue = new Queue(QUEUES.LLM_ANALYSIS, { connection: redis });

    let succeeded = 0;
    let failed = 0;
    for (const o of orphans) {
      try {
        await queue.add(
          JOBS.GENERATE_DOC_UPDATE_DRAFT,
          {
            orgId: o.orgId,
            proposalId: o.id,
          } satisfies GenerateDocUpdateDraftPayload,
          { removeOnComplete: true, removeOnFail: false },
        );
        process.stdout.write(`  ✓ ${o.id} enqueued\n`);
        succeeded += 1;
      } catch (err) {
        process.stdout.write(
          `  ✗ ${o.id}  ${err instanceof Error ? err.message : String(err)}\n`,
        );
        failed += 1;
      }
    }
    await queue.close();
    process.stdout.write(
      `\nEnqueued ${succeeded}/${orphans.length} (${failed} failed).\n`,
    );
  } finally {
    await prisma.$disconnect();
    await redis.quit();
  }
}

// Only run main() when executed as a script, NOT when imported by tests.
const isDirectRun =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("enqueue-drafter-for-orphaned-proposals.ts");
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(
      `enqueue-drafter-for-orphaned-proposals failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
