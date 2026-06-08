import { PrismaClient } from "@prisma/client";
import { fileURLToPath } from "node:url";
import { extractStructuralFingerprint } from "@antatlas/shared";
import { baseLogger } from "../lib/logger.js";

// P3.C.2 — backfill ConfluencePage.structuralFingerprint from existing
// content rows, then drop the content column in a follow-up step.
//
// Asymmetry to be aware of: P2.1 (`34f1728`, migration
// `20260502105356_replace_confluence_content_with_fingerprint`) already
// dropped `content` on the engine_redesign branch's dev DB. Production
// hasn't run that migration yet — its rows still carry `content`. This
// script is the bridge: run it on production BEFORE the P2.1 migration
// goes live so the fingerprint exists before the column is dropped.
//
// Safety guarantees:
//   1. Probes information_schema first — if `content` is already gone
//      (e.g. the engine_redesign dev DB or any environment that has
//      already migrated), the script is a no-op and exits cleanly. Keeps
//      the script safe to run anywhere; nothing is destructive.
//   2. Idempotent — only rows where `content IS NOT NULL` AND
//      `structuralFingerprint IS NULL` are scanned. Re-running picks up
//      only what's still missing; rows already backfilled by an earlier
//      run or a concurrent webhook are skipped.
//   3. Raw SQL — the engine_redesign Prisma client doesn't expose the
//      `content` field, so we go through `$queryRaw`/`$executeRaw`. This
//      keeps the script working on the production DB (column present)
//      and also working on engine_redesign (column absent → no-op).
//   4. Batched — fetches BATCH_SIZE rows at a time. Because each batch
//      shrinks the matching set (rows just backfilled no longer match
//      `structuralFingerprint IS NULL`), no cursor pagination is needed.

const logger = baseLogger("backfillConfluencePageFingerprint");

const BATCH_SIZE = 100;

export interface BackfillResult {
  /** True when the `content` column was found on `confluence_pages`. False
   *  means the script ran on a DB that's already migrated past P2.1, in
   *  which case nothing was scanned or backfilled. */
  contentColumnPresent: boolean;
  rowsScanned: number;
  rowsBackfilled: number;
}

/** Pruned PrismaClient surface used by the backfill — keeps tests free of
 *  the full client and makes the contract explicit. */
export type BackfillPrisma = Pick<PrismaClient, "$queryRaw" | "$executeRaw">;

export async function backfillConfluencePageFingerprint(
  prisma: BackfillPrisma,
): Promise<BackfillResult> {
  const probe = await prisma.$queryRaw<Array<{ column_name: string }>>`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'confluence_pages' AND column_name = 'content'
    LIMIT 1
  `;
  if (probe.length === 0) {
    logger.info("confluence_pages.content column not present — nothing to backfill");
    return { contentColumnPresent: false, rowsScanned: 0, rowsBackfilled: 0 };
  }

  logger.info({ batchSize: BATCH_SIZE }, "confluence_pages.content present — starting backfill");

  let rowsScanned = 0;
  let rowsBackfilled = 0;

  while (true) {
    const rows = await prisma.$queryRaw<Array<{ id: string; content: string }>>`
      SELECT id, content
      FROM confluence_pages
      WHERE content IS NOT NULL
        AND "structuralFingerprint" IS NULL
      ORDER BY id
      LIMIT ${BATCH_SIZE}
    `;

    if (rows.length === 0) break;

    for (const row of rows) {
      rowsScanned++;
      const fp = extractStructuralFingerprint(row.content);
      await prisma.$executeRaw`
        UPDATE confluence_pages
        SET "structuralFingerprint" = ${JSON.stringify(fp)}::jsonb
        WHERE id = ${row.id}
      `;
      rowsBackfilled++;
    }

    logger.info(
      { batchSize: rows.length, rowsBackfilled, rowsScanned },
      "Backfilled batch",
    );
  }

  logger.info({ rowsScanned, rowsBackfilled }, "Backfill complete");
  return { contentColumnPresent: true, rowsScanned, rowsBackfilled };
}

// CLI entry — runs only when executed directly (e.g.
// `node dist/scripts/backfillConfluencePageFingerprint.js`).
const isMain = process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const prisma = new PrismaClient();
  try {
    const result = await backfillConfluencePageFingerprint(prisma);
    logger.info(result, "Backfill script finished");
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      "Backfill script failed",
    );
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}
