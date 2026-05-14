# Ingest — parallelize Confluence space pulls

**Status:** Backlog — P2 perf.
**Effort estimate:** 1 day.
**Depends on:** nothing.

---

## The finding

`ingestConfluence.ts` pulls spaces **sequentially** (visible in the worker log):

```
Upserting pages — testspace1 (6 pages)
Upserting pages — testspace2 (6 pages)
Upserting pages — testspace3 (7 pages)
Upserting pages — testspace4 (6 pages)
```

Each `Upserting pages` is one API call to Confluence + N upserts. On a test org with 4 spaces × 6-7 pages this is fast (~1s total). On a real org with 50+ spaces this scales linearly: ~30s just for the API round-trips.

## Proposed fix

Wrap the per-space ingestion in `Promise.all` with a concurrency cap:

```ts
const INGEST_SPACE_CONCURRENCY = 5; // Confluence rate-limit is ~600 req/min; 5 parallel is conservative
for (let i = 0; i < spaces.length; i += INGEST_SPACE_CONCURRENCY) {
  await Promise.all(
    spaces.slice(i, i + INGEST_SPACE_CONCURRENCY).map(s => ingestSpace(s)),
  );
}
```

`linkDocsToCode` already uses this pattern (`LINK_CONCURRENCY = 3`).

## Risk

- **Confluence rate-limit headers.** Atlassian returns `X-RateLimit-NearLimit` + `Retry-After` on throttle. Currently `ingestConfluence` doesn't read these; sequential happened to avoid hitting them. Parallel will hit them on bigger orgs. Add a small retry-with-backoff wrapper for rate-limit responses.

- **DB write contention.** 5 parallel upserts to `confluence_pages` should be fine — each goes to different page IDs. No risk unless schema has unexpected serialization (no signs of it).

## Verification

- Existing tests stay green (they use mocked fetches; concurrency doesn't change correctness).
- Integration smoke: real ingest against test org with 50 spaces. Time before/after.

## Out of scope

- Smart "only refetch spaces with new pages" — that's the `refresh-incremental-linking.md` territory at a different layer (page-level, not space-level).
- Per-space parallelism inside a single space (CQL pagination is already cursor-based; sequential within a space is the right design).
