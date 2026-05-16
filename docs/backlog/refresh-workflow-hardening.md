# Refresh-workflow hardening — backlog of deferred items

**Status:** Backlog — sprint S3 (2026-05-16) shipped the four top-priority
items (always-enqueue freshness · GitHub-side dedup · SIGTERM lock release
+ TTL reduction · worker version chip). The five below remain.

**Effort estimates:** noted per-item. None block pilot.

---

## Context

Live dogfooding of the Refresh button on 2026-05-16 exposed three
compounding failure modes that together produced the user-visible
symptom **"click Refresh → nothing changes"**:

1. **Stuck-state from worker deploy skew** — the freshness-recompute
   trigger was gated on `inserted > 0` in the ingest job, so any worker
   restart that crossed a commit boundary permanently lost the
   recompute trigger for that commit.
2. **Orphan org-locks after SIGKILL** — `service.sh stop` does
   `SIGTERM → 5s wait → SIGKILL`. The worker had no SIGTERM handler,
   so a kill mid-job left `orglock:*` keys in redis for the full 10-min
   TTL. Queued jobs all hit the lock-busy retry cap and got dropped.
3. **No GitHub-side dedup on Refresh** — rapid Refresh clicks piled
   into the queue; each click serialized behind the same org-lock and
   exhausted the 9-retry `_lockBusyRetries` cap. The counter
   persisted across worker generations via job-data.

Sprint S3 closed all three with code changes. The items below are the
follow-ups that surfaced during the same diagnosis but were
deliberately deferred — either because they need infra changes (1),
need a longer design pass (2, 3), or are pre-existing backlog with
clearer triggers elsewhere (4, 5).

---

## 1. Local-dev webhook tunneling (smee.io / cloudflared)

**Why deferred:** real-time push-driven recompute (S1.3 chain) doesn't
work in dev because GitHub can't reach `localhost:3001`. The Refresh
button (S3.1 always-enqueue) is the working substitute. Real-time
freshness recompute requires a public-reachable webhook endpoint.

**Workaround for dev:** run a smee.io tunnel or
`cloudflared tunnel --url http://localhost:3001` and register the
public URL as the webhook target on the GitHub App settings.

**Trigger to revisit:** when the pilot deploys to a publicly-reachable
URL, the webhook chain becomes the primary freshness trigger and the
Refresh button drops back to operator-emergency status.

**Effort:** zero code (config/docs only).

---

## 2. Drop stale `_lockBusyRetries` on worker startup

**Why deferred:** today the lock-busy retry counter lives in BullMQ
job-data and persists across worker generations. A job dropped by
worker A's 9-retry exhaustion may have started its countdown on a
worker that no longer exists — worker B inherits the count and may
drop the job on contact even though it just booted.

**S3.3 partially mitigates this** by ensuring SIGTERM releases locks
(so worker B usually finds the queue clean). But a SIGKILL'd worker A
still leaves jobs with `_lockBusyRetries >= 5` that worker B inherits.

**Proposed fix:** worker boot scans every queue's `wait` + `delayed`
job sets, finds jobs with `_lockBusyRetries > 0`, and resets the
counter via `job.updateData({ ..., _lockBusyRetries: 0 })`. Run BEFORE
starting the BullMQ Worker instances.

**Trigger to revisit:** any future incident where worker B drops jobs
on boot with `_lockBusyRetries` already-high. Easy to spot in worker.log.

**Effort:** ~half day.

**File hint:** `packages/worker/src/index.ts` (before the `new Worker(...)`
lines); use the existing `Queue` instances from `./queues.js` + the
BullMQ `Queue.getWaiting()` + `Queue.getDelayed()` APIs.

---

## 3. BullMQ worker-class split (long-running jobs)

**Pre-existing backlog:** see `docs/backlog/bullmq-job-classes.md` from
Sprint S1.

**Why it's relevant here:** the 8-min Claude drafter (P2.B.1 fix
2026-05-14) and a 60s ingest live in the same Node process. Even with
PROPOSAL_PIPELINE_SCOPE split off, a long drafter pins one of the
LLM_ANALYSIS worker's 3 concurrency slots. Today's worker has
concurrency 3 on the LLM queue, so 3 simultaneous drafters fully
saturate it and starve everything else routed through that queue.

**S3-relevant only as context.** No new ticket here — the existing
backlog doc covers it.

---

## 4. GitHub sync-stage on `github_connections`

**Pre-existing backlog:** see `docs/backlog/sync-honesty.md` ticket #1.

**Relevance to S3:** S3.2 (GitHub-side dedup) reads
`syncJob.findFirst({ scope: "org", status: "active" })` to decide
whether to skip the enqueue. This is honest but coarse — it doesn't
distinguish "fetching repos" from "ingesting commits" from "extracting
deps". A richer `gitHubConnection.syncStage` field (mirroring
Confluence's 11-field state model) would let the UI step through the
GitHub side of the pipeline the way it does for Confluence.

No new ticket here — pre-existing.

---

## 5. Webhook health indicator

**Pre-existing backlog:** see `docs/backlog/sync-honesty.md` ticket #3.

**Relevance to S3:** ties to item #1 above (webhook tunneling). Once
the pilot has webhooks working, an indicator like "Last push received:
14m ago via webhook" on the Freshness page catches webhook-secret
misconfiguration silently dropping events.

No new ticket here — pre-existing.

---

## Already shipped (for grep)

- ✅ **S3.1** Always-enqueue org-wide `COMPUTE_FRESHNESS` (60s delay)
  on every Refresh click — `packages/api/src/routes/freshness.ts`.
- ✅ **S3.2** GitHub-side `already_running` dedup mirrors the
  Confluence dedup at the same surface.
- ✅ **S3.3** SIGTERM/SIGINT handler in `packages/worker/src/index.ts`
  releases all held org-locks via `releaseAllHeldLocks()`. TTL lowered
  from 10min to 2min as defense-in-depth for the SIGKILL-only case.
- ✅ **S3.4** Worker version chip on FreshnessPage (and
  `GET /api/v1/health/worker` endpoint) surfaces deploy skew —
  the failure mode that drove this sprint.
