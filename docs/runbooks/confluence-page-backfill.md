# Confluence page fingerprint backfill (P3.C.2)

One-shot script that computes `ConfluencePage.structuralFingerprint` from
the existing `ConfluencePage.content` column on **production**. Must run
before the P2.1 migration (`20260502105356_replace_confluence_content_with_fingerprint`)
is applied to production, since that migration drops the `content` column.

## Why

P2.1 replaced the full body store (`content`) with a structural fingerprint
(`structuralFingerprint`) for new ingests. Existing rows still hold
`content` and have `structuralFingerprint = NULL` until they next change.
This script populates the fingerprint for every existing row so the
column drop is safe.

The script is **safe to re-run** (idempotent) and **safe to run in any
environment** (no-op when the `content` column is already absent).

## When to run

During the production cutover window, **before** applying the P2.1
migration. Sequence:

1. Deploy the engine_redesign branch worker (which contains this script)
   to production, but pause `prisma migrate deploy`.
2. Run this script against the production DB.
3. Verify counts.
4. Run `prisma migrate deploy` to apply the column drop.

Skipping step 2 means the `content` column is dropped before fingerprints
are computed; once dropped the data is unrecoverable from the DB (only
re-fetchable from Confluence via a slow ephemeral re-ingest).

## How to run

From the `antatlas-api/` repo root, with `DATABASE_URL` pointed at
production:

```bash
pnpm --filter @antatlas/worker build
pnpm --filter @antatlas/worker backfill:confluence-fingerprint
```

(The script is also runnable directly:
`node --env-file=../../.env packages/worker/dist/scripts/backfillConfluencePageFingerprint.js`)

## What you'll see

The script logs (pino JSON):

- `confluence_pages.content present — starting backfill` — column found.
- One log line per batch with a running `rowsBackfilled` / `rowsScanned`
  count.
- `Backfill complete` with the final tallies.
- The last line is `Backfill script finished` with the same `BackfillResult`
  shape.

If the column has already been dropped (engine_redesign dev DB or a
production environment that's already migrated):

- `confluence_pages.content column not present — nothing to backfill` and
  `contentColumnPresent: false`. Exit code 0; nothing was changed.

## Verification

After the script completes, confirm:

```sql
SELECT
  COUNT(*) FILTER (WHERE content IS NOT NULL AND "structuralFingerprint" IS NULL) AS missing,
  COUNT(*) FILTER (WHERE "structuralFingerprint" IS NOT NULL)                     AS backfilled,
  COUNT(*)                                                                         AS total
FROM confluence_pages;
```

`missing` should be 0 (or a very small number if a webhook concurrently
deleted a fingerprint and is mid-rebuild — re-run the script if so).

Then it's safe to apply `prisma migrate deploy` and let P2.1 drop the
`content` column.

## If something goes wrong

The script aborts on the first `UPDATE` failure (a constraint violation,
DB outage, etc.). Re-run after fixing the underlying issue — the
`content IS NOT NULL AND structuralFingerprint IS NULL` filter ensures
already-backfilled rows are skipped on the second pass.

If a row's `content` is corrupted/unparseable, the fingerprint extractor
still produces a valid (empty) fingerprint — these rows will be
backfilled with `{version: 1, headings: [], linkUrls: [], codeBlockHashes: [], contentLength: <bytes>}`.
That's the same shape new ingests would produce for an empty page, so
freshness/matching downstream behaves consistently.

## Out of scope

- Dropping the `content` column. Already handled by P2.1 migration; this
  script only fills fingerprints.
- Re-fetching pages from Confluence. The script only reads the existing
  stored `content`; if a page was never ingested it has no row to
  backfill.
