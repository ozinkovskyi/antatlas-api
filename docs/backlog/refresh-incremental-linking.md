# Refresh — incremental linking (only changed pages)

**Status:** Backlog — P1 perf.
**Effort estimate:** 2-3 days.
**Depends on:** nothing — `linkDocsToCode` already accepts a `pageIds` filter.

---

## The finding

`linkDocsToCode.ts` currently processes **every page in the org** on every refresh (`linkDocsToCode.ts:205-207`):

```ts
for (let i = 0; i < pages.length; i += LINK_CONCURRENCY) {
  await Promise.all(pages.slice(i, i + LINK_CONCURRENCY).map(processPage));
}
```

The job ALREADY has a `pageIds` parameter that scopes processing — used by `processWebhook.ts` and `processConfluencePageEvent.ts` for targeted relinks. The manual refresh path just doesn't use it.

On a 26-page test org this is ~25s. On a 1000-page real org with Claude-fallback firing for low-coverage pages, this scales linearly: ~15 minutes per refresh. Most of those pages haven't changed since the last link — we're re-doing identical work.

## Proposed fix

### 1. `ingestConfluence` flags changed pages

`ingestConfluence.ts` already compares `contentHash` on upsert. After ingestion completes, collect the page IDs whose hash actually changed and pass them downstream:

```ts
const changedPageIds: string[] = [];
// inside the upsert loop:
if (existing?.contentHash !== newHash) changedPageIds.push(page.id);

// at end:
await llmQueue.add(JOBS.LINK_DOCS_TO_CODE, {
  orgId,
  pageIds: changedPageIds.length > 0 ? changedPageIds : undefined,
});
```

If `changedPageIds.length === 0`, optionally skip linking entirely. Compute is fast; can still re-run.

### 2. New-page detection

Newly-ingested pages (no row before) always go into `changedPageIds` — they have no `contentHash` history.

### 3. Deleted-page handling

Pages removed from Confluence are pruned by `ingestConfluence`. They're handled by `DocCodeRef`'s `ON DELETE SET NULL` foreign key + the 7-day reap (`linkDocsToCode.ts:213-218`). No change needed here.

### 4. Repo-side changes

When the linking pipeline is triggered by a **repo push** (not a Confluence ingest), the affected pages are different — we want to re-link pages that reference the changed files. `processWebhook.ts:113` already passes a curated `pageIds`. This is already correct.

## Expected impact

- Test org (26 pages, all unchanged): linking drops from 25s → ~1s (just the "no changes detected" log + idempotent compute kick).
- Real org (1000 pages, ~5 changed per day): linking drops from 15 min → ~30s.

## Risk

- Stale `contentHash` → false-negative skips. Mitigated by the daily nightly sync job (already in place — runs at 02:00 UTC) which re-links everything.

## Verification

A test in `__tests__/jobs/linkDocsToCode.test.ts` that asserts: when called with `pageIds: ["page-1", "page-2"]`, the LLM call is made for at most those two pages (and not for any others in the fixture).

## Out of scope

- Smart re-linking of pages that didn't change but whose linked **code** changed (different signal, different cycle — handled by webhook-triggered relinks).
