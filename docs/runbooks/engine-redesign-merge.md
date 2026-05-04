# Engine-redesign branch → main merge runbook (P3.C.1)

Merging `dev-engine-redesign` into `main` after Phase 1 + Phase 2 + 12/17 of
Phase 3 shipped. The 13 incremental migrations introduced on this branch
have been squashed into one (`20260504130000_engine_redesign_squash`) so
fresh installs and production cutover apply a single consolidated
migration instead of replaying 13.

## What's in the squash

The squash is the verbatim concatenation of these 13 migrations, in the
order they were originally applied:

1. `20260501124137_add_source_fetch_audit` (P1.5a)
2. `20260501125749_add_repo_change_event_and_signals` (P1.2a/c, P1.3a)
3. `20260501140036_add_unique_signal_per_event_path` (P1.2c follow-up)
4. `20260501140617_add_spec_change_signals` (P1.3a)
5. `20260501141625_add_freshness_evidence_pointers` (P1.4a)
6. `20260502105356_replace_confluence_content_with_fingerprint` (P2.1)
7. `20260502110824_add_doc_in_repo_change_signals` (P2.3)
8. `20260502111259_add_organization_settings` (P2.4)
9. `20260502112223_add_doc_source_evergreen` (P2.9)
10. `20260502112531_add_repo_change_event_commit_kind` (P2.8)
11. `20260502112732_add_retention_ttl_fields` (P2.7)
12. `20260502151351_drop_freshness_score_related_commits` (P3.B.3)
13. `20260502154407_add_retention_sweep_runs` (P3.B.7)

Each block is preceded by a `-- ── <original name>` header so the squash
file is auditable: every SQL statement is traceable back to its source
migration.

## Pre-merge: dev-DB reset

Anyone with an `engine_redesign` dev DB has the 13 individual migrations
recorded in `_prisma_migrations`. Now that those directories are gone,
Prisma will see a drift ("13 applied migrations no longer on disk") and
refuse to run `migrate dev`. The fix is to reset:

```bash
# In antatlas-api/, with Postgres + Redis running via docker compose:
pnpm db:push --accept-data-loss     # OR:  pnpm exec prisma migrate reset --force
pnpm --filter @antatlas/shared build
pnpm test                            # confirm all suites still green
```

`migrate reset` drops the dev DB, recreates it, applies every migration
on disk (the 13 main baseline migrations + the squashed one), regenerates
the Prisma client, and runs `db:seed` if configured. Dev data is lost —
that's the trade-off, and it's why this step was deferred until merge prep.

## Pre-merge: production cutover sequence

The squash is **destructive on a database that has already applied the 13
individual migrations**, because Prisma's `_prisma_migrations` table won't
match. Prod has only main's migrations applied, so this isn't an issue —
the squash is brand new to prod. Sequence:

1. Set `RETENTION_DRY_RUN=true` + `OPS_SLACK_WEBHOOK_URL` on the worker
   (see [P3.C.3 changes](../../packages/worker/src/jobs/reapRetentionJob.ts)
   and `.env.example`). Let the nightly reaper run for ~7 days; verify
   per-org counts via Slack. **Do NOT proceed until counts look sane.**
2. Run the ConfluencePage fingerprint backfill against prod with the OLD
   schema still in place — see
   [confluence-page-backfill runbook](confluence-page-backfill.md). This
   step **must happen before** the squashed migration applies, because
   the squash includes the `DROP COLUMN content` from P2.1.
3. Deploy main with the squashed migration. `prisma migrate deploy` adds
   one row to `_prisma_migrations` and runs the 278-line consolidated SQL
   in one transaction.
4. Flip `RETENTION_DRY_RUN=false` to enable real deletes.

## Why squash on `dev-engine-redesign` (not on main)

Squashing on the branch means main's commit history records a single
"engine redesign" migration entry rather than 13. The PR diff stays
readable: reviewers see one new migration directory, the contents are
the same SQL that ran in dev, and there's no whole-file noise from the
13 deletions (they only existed on the branch and never on main).

## If the squash needs to be regenerated

If anything more lands on `dev-engine-redesign` before merge that adds a
new migration:

1. Add the new migration normally (`pnpm db:migrate dev --name <thing>`).
2. Re-run the concatenation:
   ```bash
   for d in packages/shared/prisma/migrations/2026050*/; do
     name=$(basename "$d")
     case "$name" in 20260504130000_engine_redesign_squash) continue ;; esac
     echo "-- ───────────────────────────────────────────────────────────────────────"
     echo "-- ── $name"
     echo "-- ───────────────────────────────────────────────────────────────────────"
     cat "$d/migration.sql"
     echo
   done > packages/shared/prisma/migrations/20260504130000_engine_redesign_squash/migration.sql
   ```
3. Delete the source migration directories again, leaving only the
   squashed one.
4. Reset the dev DB.

If the new work introduces a destructive change that conflicts with an
earlier squashed migration (rare — the original 13 are append-only or
column-replacing), prefer using a fresh shadow DB + `prisma migrate diff
--from-migrations` to rebuild a clean squash rather than concatenating.

## Out of scope for this runbook

- The Atlassian-scope-gated items P3.B.1 / P3.B.2 (auto-subscribe
  Confluence webhooks + per-org webhook secrets). Tracked separately;
  manual workaround remains the
  [Confluence webhooks runbook](confluence-webhooks.md).
- Squashing migrations on main itself. Main's history isn't touched.
