// Operator script — force re-link of Confluence pages by nulling the
// Win #13 contentHash gate. Useful for:
//
//   • Demoing the linker pipeline end-to-end on a stable Confluence
//     corpus (re-syncs over unchanged content normally short-circuit
//     to "0 LLM calls — all 30 pages skipped (hash unchanged)").
//   • Diagnosing why AI usage didn't move after a re-sync — running
//     this once and re-triggering LINK_DOCS_TO_CODE forces the full
//     pipeline including LLM matching for ambiguous pages.
//   • Recovering after a buggy linker run wrote bad lastLinkedAtContentHash
//     values that need to be cleared.
//
// Usage:
//   pnpm --filter @antatlas/api exec tsx scripts/force-relink.ts <orgId>
//   pnpm --filter @antatlas/api exec tsx scripts/force-relink.ts <orgId> --enqueue
//
// Default: dry-run. Reports how many pages WOULD be reset. With
// --enqueue: nulls lastLinkedAtContentHash on all org pages AND enqueues
// LINK_DOCS_TO_CODE to re-process them. Cost: every page now runs
// deterministic + (possibly) LLM matching — typical Haiku call is
// ~$0.003/page, so 30 pages ≈ $0.09.
//
// Safe to re-run. Idempotent — nulled rows stay nulled until the next
// successful link writes back the hash.

import IORedis from "ioredis";
import { Queue } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { JOBS, QUEUES } from "@antatlas/shared";
import { config } from "../src/config.js";

interface CliArgs {
  orgId: string;
  enqueue: boolean;
}

export function parseArgs(argv: string[]): CliArgs {
  const args = argv.slice(2);
  const orgId = args.find((a) => !a.startsWith("--"));
  const enqueue = args.includes("--enqueue");
  if (!orgId) {
    throw new Error(
      "Required <orgId>. Usage: tsx scripts/force-relink.ts <orgId> [--enqueue]",
    );
  }
  return { orgId, enqueue };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const prisma = new PrismaClient();
  try {
    const pages = await prisma.confluencePage.findMany({
      where: { space: { orgId: args.orgId } },
      select: { id: true, contentHash: true, lastLinkedAtContentHash: true },
    });
    const wouldReset = pages.filter(
      (p) =>
        p.contentHash !== null &&
        p.lastLinkedAtContentHash === p.contentHash,
    );

    process.stdout.write(
      `Org ${args.orgId}\n` +
        `  Total pages:             ${pages.length}\n` +
        `  hash unchanged (skipped on next link): ${wouldReset.length}\n` +
        `  hash changed (would link anyway):      ${pages.length - wouldReset.length}\n\n`,
    );

    if (!args.enqueue) {
      process.stdout.write(
        "Dry-run only — pass --enqueue to actually null the hash + re-enqueue.\n",
      );
      return;
    }

    if (wouldReset.length === 0) {
      process.stdout.write("Nothing to reset.\n");
      return;
    }

    const updated = await prisma.confluencePage.updateMany({
      where: {
        space: { orgId: args.orgId },
        lastLinkedAtContentHash: { not: null },
      },
      data: { lastLinkedAtContentHash: null },
    });
    process.stdout.write(`Reset ${updated.count} page(s).\n`);

    const redis = new IORedis({
      host: config.REDIS_HOST,
      port: config.REDIS_PORT,
      maxRetriesPerRequest: null,
    });
    try {
      const queue = new Queue(QUEUES.LLM_ANALYSIS, { connection: redis });
      const job = await queue.add(JOBS.LINK_DOCS_TO_CODE, {
        orgId: args.orgId,
      });
      process.stdout.write(
        `Enqueued ${JOBS.LINK_DOCS_TO_CODE} job id=${job.id}.\n` +
          "Watch worker.log for `Doc-code linking complete` with the stats breakdown.\n",
      );
      await queue.close();
    } finally {
      await redis.quit();
    }
  } finally {
    await prisma.$disconnect();
  }
}

const invokedAsScript = process.argv[1]?.endsWith("force-relink.ts");
if (invokedAsScript) {
  main().catch((err) => {
    process.stderr.write(
      `Force-relink failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(2);
  });
}
