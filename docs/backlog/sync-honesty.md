# Sync honesty — backlog of deferred items

**Status:** Backlog — sprint S1 (2026-05-15) shipped the three top-priority
items. The four below remain.

**Effort estimates:** half-day each. None block pilot.

---

## Context

Staff-Eng review of the Refresh feature surfaced an asymmetry: Confluence
sync state had a rich UI surface (`syncStage` + progress + cancel +
dropped-reason banner + last-synced timestamp), but GitHub had no
equivalent. The dashboard's "Refresh" button only re-ingested Confluence,
even though users expected it to refresh everything.

Sprint S1 closed the three highest-impact gaps:

1. ✅ **S1.1** — `POST /freshness/refresh` now enqueues both
   `INGEST_CONFLUENCE` and `INGEST_REPOS`.
2. ✅ **S1.2** — new `GET /api/v1/github/last-sync` endpoint +
   `useGitHubLastSync` hook + GitHub stepper on the Freshness page +
   dual-timestamp tooltip on the Refresh button.
3. ✅ **S1.3** — `processPushEvent` extracts page-lookup into
   `affectedPagesForCommit` helper and enqueues targeted
   `COMPUTE_FRESHNESS` for affected pages. PR-merge path stays unchanged
   (it had this logic already; the helper is the shared abstraction for
   any future commit-driven path).

The four items below are real but lower priority. Each has an explicit
re-open trigger so we don't ship them speculatively.

---

## Backlog #1 — GitHub sync-stage on `github_connections`

**Effort:** ~half day.

Today GitHub sync progress is surfaced via the generic `syncJob` table
(used by both Confluence and GitHub for org-wide ingests, repo-scoped
re-sync, etc.). The Freshness page reads `progress` (0-100) +
`startedAt` from there.

What's missing vs Confluence: per-stage breakdown (e.g.
`fetching-repos → walking-files → extracting-deps`), a
`syncDroppedReason` banner when a job is silently dropped, and a
`syncCancelRequestedAt` primitive for cooperative cancellation.

**Re-open trigger:** the existing `syncJob.progress` (0-100) proves
insufficient for triage. Likely signals: an operator opens dogfooding
worker logs to debug "why did sync stop at 47%?" because the UI can't
say which stage it's in.

**Implementation sketch:** mirror Confluence's columns on
`github_connections` (`syncStage`, `syncStartedAt`, `syncFinishedAt`,
`syncError`, `syncDroppedAt`, `syncDroppedReason`,
`syncCancelRequestedAt`). Worker `ingestRepos.ts` writes per-stage
transitions. Extend `/api/v1/github/last-sync` to surface them.

---

## Backlog #2 — GitHub-side cancel symmetry

**Effort:** ~half day.

Confluence has `POST /api/v1/freshness/refresh/cancel` (sets
`syncCancelRequestedAt`; worker reads at chunk boundaries). GitHub has
no equivalent — a long-running re-sync can't be canceled from the UI;
the user has to wait for it to complete or for the worker to crash.

**Re-open trigger:** a stuck GitHub ingest in dogfooding that the user
needs to abort. Likely signal: support ticket of the shape "GitHub
sync been running for 20 minutes and the dashboard is frozen, please
help" — the same UX failure that drove Confluence cancel originally.

**Implementation sketch:** add `cancelRequestedAt` to either the
generic `syncJob` row (simpler) or `github_connections` (after #1
lands). Worker `ingestRepos.ts` reads it at repo-loop boundaries and
short-circuits. New `POST /api/v1/github/sync-repos/cancel` route.

---

## Backlog #3 — Webhook health indicator

**Effort:** ~half day.

GitHub push events flow through the webhook handler at
`packages/api/src/routes/github.ts:415-487`. If the webhook secret is
mis-configured (rotated on the GitHub side without the AntAtlas env
update), pushes are silently dropped — the route returns 401 to
GitHub, which logs the failure but doesn't surface it to AntAtlas.

A "Last webhook push received: 14m ago" indicator on the Freshness
page would expose this — if the timestamp is hours stale while the
user is actively pushing, the secret is broken.

**Re-open trigger:** a confirmed webhook-delivery gap in dogfooding.
Likely signal: a freshness state that should have flipped to stale
after a push but didn't, root-caused to a 401 on the webhook delivery
log at github.com/settings/installations/{id}/advanced.

**Implementation sketch:** record `lastReceivedAt` on
`github_connections` (or `webhook_events` table if we want per-delivery
audit). Surface on the Freshness page as a soft warning when
`lastReceivedAt > 4 hours ago AND syncJob.lastCompletedAt < lastReceivedAt`.

---

## Backlog #4 — Per-page "last evaluated at" indicator

**Effort:** ~half day.

Each Freshness row shows a state (`Fresh / Drifting / Stale / Draft`)
but no indication of when that state was last computed. The
`freshnessScores` table has `computedAt` per page, but it's not
surfaced in the dashboard.

A reviewer asking "when was this last checked?" has no in-product
answer today.

**Re-open trigger:** pilot users asking "is this state stale?" in
qualitative feedback. Likely signal: a multi-day-old freshness state
being treated as authoritative because the UI doesn't surface its age.

**Implementation sketch:** add `lastEvaluatedAt: string | null` to the
freshness-table row (already available server-side as
`freshnessScores[0].computedAt`). Render as a tooltip on the state
chip: "Last evaluated 3m ago".

---

## What this sprint deliberately did NOT do

- **No schema migration.** S1.2 composes existing tables
  (`Repository.lastSyncedAt` + `syncJob`) rather than adding GitHub
  sync-state columns. If the UI proves insufficient (re-open trigger
  for #1), escalate via that backlog item.
- **No webhook-secret rotation flow.** Out of scope — assumed correct
  at install time. Detection (backlog #3) is the lower-effort path.
- **No nightly cron change.** The `0 2 * * *` GitHub full-sync still
  fires unchanged. Sprint S1 is additive: webhook-driven recompute
  + button-driven full refresh + nightly cron all coexist.
