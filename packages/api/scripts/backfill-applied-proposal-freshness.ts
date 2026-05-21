// Operator script: backfill the after-publish freshness recompute for
// proposals that were applied BEFORE the writeback worker learned to
// bump ConfluencePage.lastUpdatedAt + enqueue COMPUTE_FRESHNESS.
//
// Without this backfill, those pages stay on the dashboard with their
// pre-publish staleDays (potentially weeks) until the next full
// Confluence ingest pulls Confluence's authoritative version.when.
//
// Usage:
//   pnpm --filter @antatlas/api exec tsx scripts/backfill-applied-proposal-freshness.ts
//   pnpm --filter @antatlas/api exec tsx scripts/backfill-applied-proposal-freshness.ts --apply
//
// Default is dry-run: lists every candidate but writes nothing. `--apply`
// performs the bump + enqueue. Safe to re-run — idempotent because a
// re-run finds no candidates (lastUpdatedAt is now >= appliedAt).
//
// Idempotency: the freshness chain de-dupes naturally because re-running
// COMPUTE_FRESHNESS on the same page produces the same state (or
// improves it). Worst case: a duplicate enqueue costs ~one freshness
// recompute per page — cheap.

import IORedis from "ioredis";
import { Queue } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { JOBS, QUEUES } from "@antatlas/shared";
import { config } from "../src/config.js";

/** A proposal+page row pair used by the candidate selector. Loosely
 *  typed so tests don't need real Prisma rows. */
export interface ProposalPageRow {
  proposalId: string;
  orgId: string;
  status: string;
  appliedAt: Date | null;
  pageId: string;
  pageLastUpdatedAt: Date | null;
}

/** A row selected for backfill. Pure data — the queueing code at the
 *  bottom of this file consumes the list directly. */
export interface BackfillCandidate {
  proposalId: string;
  orgId: string;
  pageId: string;
  /** Original page timestamp before this script runs. Recorded so the
   *  --apply output can show what was bumped. */
  staleLastUpdatedAt: Date;
  /** Apply timestamp on the proposal. The gap (appliedAt - pageLastUpdatedAt)
   *  is the size of the dashboard's drift lie pre-backfill. */
  appliedAt: Date;
}

/** Pure selector: filter the populated rows down to those that genuinely
 *  need a backfill. Exported for testing. */
export function selectBackfillCandidates(
  rows: ProposalPageRow[],
): BackfillCandidate[] {
  const out: BackfillCandidate[] = [];
  for (const r of rows) {
    // Only `applied` proposals are in scope. `applying` is mid-flight
    // (the writeback worker will handle it). `open` / `superseded` /
    // `dismissed` never wrote to Confluence in the first place.
    if (r.status !== "applied") continue;
    // Without appliedAt we can't compare — the row is older data we
    // can't reason about; safer to skip.
    if (!r.appliedAt) continue;
    // Missing page row → orphan link, log + skip (matches the same
    // defensive branch in the worker).
    if (!r.pageLastUpdatedAt) continue;
    // The candidate condition: the page was last "updated" BEFORE the
    // proposal was applied. That's exactly the gap the writeback worker
    // now closes going forward; this backfill closes it retroactively.
    if (r.pageLastUpdatedAt.getTime() >= r.appliedAt.getTime()) continue;
    out.push({
      proposalId: r.proposalId,
      orgId: r.orgId,
      pageId: r.pageId,
      staleLastUpdatedAt: r.pageLastUpdatedAt,
      appliedAt: r.appliedAt,
    });
  }
  return out;
}

/** Render the candidate list as a human-readable table for dry-run
 *  output. Exported for testing the exact format. */
export function formatCandidateTable(candidates: BackfillCandidate[]): string {
  if (candidates.length === 0) return "  (none — nothing to backfill)";
  const lines = candidates.map((c) => {
    const driftMs = c.appliedAt.getTime() - c.staleLastUpdatedAt.getTime();
    const driftDays = Math.floor(driftMs / (24 * 60 * 60 * 1000));
    return `  ${c.proposalId}  page=${c.pageId}  drift=${driftDays}d  applied=${c.appliedAt.toISOString()}`;
  });
  return lines.join("\n");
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
    // Pull every `applied` proposal joined with its target page. We do
    // the filtering server-side via the SQL join + status filter so the
    // result set is bounded by applied-proposal count, not all proposals.
    const rows = await prisma.docUpdateProposal.findMany({
      where: { status: "applied" },
      select: {
        id: true,
        orgId: true,
        status: true,
        appliedAt: true,
        match: {
          select: {
            docSource: {
              select: {
                confluencePage: {
                  select: { id: true, lastUpdatedAt: true },
                },
              },
            },
          },
        },
      },
    });

    const populated: ProposalPageRow[] = rows
      .filter((r) => r.match?.docSource?.confluencePage)
      .map((r) => ({
        proposalId: r.id,
        orgId: r.orgId,
        status: r.status,
        appliedAt: r.appliedAt,
        pageId: r.match!.docSource!.confluencePage!.id,
        pageLastUpdatedAt: r.match!.docSource!.confluencePage!.lastUpdatedAt,
      }));

    const candidates = selectBackfillCandidates(populated);

    process.stdout.write(
      `Found ${candidates.length} applied proposal(s) needing backfill:\n` +
        formatCandidateTable(candidates) +
        "\n",
    );

    if (!apply) {
      process.stdout.write("\n(dry-run — pass --apply to actually bump + enqueue)\n");
      return;
    }

    const freshnessQueue = new Queue(QUEUES.FRESHNESS_COMPUTATION, {
      connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
    });

    const now = new Date();
    for (const c of candidates) {
      await prisma.confluencePage.update({
        where: { id: c.pageId },
        data: { lastUpdatedAt: now },
      });
      await freshnessQueue.add(JOBS.COMPUTE_FRESHNESS, {
        orgId: c.orgId,
        pageIds: [c.pageId],
      });
      process.stdout.write(
        `  ✓ ${c.proposalId}  page=${c.pageId}  bumped to ${now.toISOString()} + enqueued\n`,
      );
    }
    await freshnessQueue.close();
    process.stdout.write(`\nApplied ${candidates.length} backfill(s).\n`);
  } finally {
    await prisma.$disconnect();
    await redis.quit();
  }
}

// Allow `import { selectBackfillCandidates }` from tests without
// triggering the side-effecting main(). The runtime CLI invocation
// drops here directly.
const isMain =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("backfill-applied-proposal-freshness.ts");
if (isMain) {
  void main().catch((err) => {
    process.stderr.write(`Backfill failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
