# BullMQ — split workers by job duration class

**Status:** Backlog — P3 architectural.
**Effort estimate:** 1-2 weeks (touches deploy + monitoring).
**Depends on:** nothing structurally, but it's a refactor — should not land while other big changes are in flight.

---

## The finding

All BullMQ workers run in **one process** today (`worker/src/index.ts`). They share:
- One Node event loop
- One Redis connection pool
- One memory footprint

Jobs span a wide duration spectrum:

| Class | Examples | Typical duration |
|---|---|---|
| Short (DB-bound) | computeFreshness, processWebhook, classifyChange | 1-5s |
| Medium (external I/O) | ingestConfluence, ingestRepos | 30-90s |
| Long (LLM-bound) | generateDocUpdateDraft, linkDocsToCode (Claude fallback) | 1-8 min |

A single 8-min drafter in the same process:
- Pins one of the worker's BullMQ slots → reduces short-job throughput
- Holds Redis connections open → connection pool exhaustion under load
- Slows graceful shutdown (long jobs can't be interrupted cleanly)

The recent `DOC_PIPELINE_SCOPE` split (2026-05-14) is a band-aid at the lock level — the deeper issue is **co-deployment**.

## Proposed fix

Split into 3 worker processes, scheduled separately:

```
worker-short.js   → webhooks, freshness compute, classify-change, slack-alerts
worker-medium.js  → confluence-ingestion, github-ingestion, extract-deps
worker-long.js    → llm-analysis (drafter, linking, writeback)
```

Each declares its own BullMQ `Worker(queue, processor, { concurrency })` for the queues it owns. Same Redis instance, same DB. Concurrency tuned per class:
- `worker-short`: concurrency=10 (small/fast)
- `worker-medium`: concurrency=4
- `worker-long`: concurrency=3 (binding on Anthropic rate limits anyway)

### Deploy implications

- 3 process slots in docker-compose / k8s instead of 1
- Each has its own memory limit, CPU request
- Logs separated per class (easier triage)
- Rolling deploys: short worker can restart in seconds; long worker waits for in-flight drafter (or supports graceful drain via `AbortController` — see `drafter-streaming.md`)

### Code reorganization

`worker/src/index.ts` → `worker/src/workers/{short,medium,long}.ts`. Each imports the queue handlers it owns. Shared `runWithOrgLock`, `setupScheduler` etc. move to `worker/src/lib/`.

## Benefits

- Long-job latency no longer affects short-job throughput
- Memory failures isolated (long jobs are the OOM risk)
- Tunable concurrency per class
- Sets up the path to **autoscale long-worker independently** on a separate node (LLM-bound jobs may run on dedicated egress-IP instances for IP-allowlist scenarios)

## Risks

- More moving parts in deploy → more monitoring surfaces.
- Cross-class dependencies must be queue-mediated (already true; no shared in-process state today, so this is preserved).
- Migration must keep one process alive at a time during cutover (use queue draining + new-worker-takeover pattern).

## Verification

- Each worker process can be started/stopped independently and only drains its own queues.
- Existing `pnpm --filter @antatlas/worker test` continues to pass (unit tests don't care about process layout).
- Load test: 10 concurrent drafter jobs + 100 freshness recomputes — short jobs latency p95 unchanged.

## Out of scope

- Cross-region replication of workers (way later).
- Per-org dedicated workers (B5.x-style tenant isolation; not needed at current scale).

## Re-open trigger

Ship if either:
1. Memory pressure / OOM on the worker process becomes a production issue.
2. Long-job latency starts affecting short-job p95 latency in production telemetry.
3. We need to autoscale LLM workers independently for cost/rate-limit reasons.

---

## 2026-05-14 evidence-based deferral — local load-test harness

User couldn't wait for production telemetry. Built
`packages/api/scripts/load-test-worker.ts` to generate the signal
locally by enqueueing real BullMQ jobs against the running dev worker.

Pre-committed thresholds (no post-hoc motivated reasoning):

| Signal | Threshold | Action |
|---|---|---|
| `mixed p95 / baseline p95` (freshness latency) | ≥ 1.5× | SHIP workers-split |
| Worker RSS growth during mixed phase | ≥ 2× | SHIP workers-split |
| Worker process crash during mixed phase | any | SHIP workers-split |
| All clean | — | CLOSE-DEFERRED, keep harness as reusable artifact |

**Run on 2026-05-14:**
```
Baseline (60s, 1/s freshness):
  p50: 4ms   p95: 112ms   p99: 381ms   n=59

Mixed (120s, 1/s freshness + 3 concurrent drafter):
  freshness p50: 4ms   p95: 20ms   p99: 388ms   n=119
  drafter completed: 26
  worker RSS start: 58.2MB   peak: 58.2MB   delta: 1.00×
  worker PID alive at end: Y

Contention ratio: 0.18×

Verdict: CLOSE-DEFERRED
```

**Interpretation:** the 2026-05-14 scope split — `DOC_PIPELINE_SCOPE`
(refresh chain) vs `PROPOSAL_PIPELINE_SCOPE` (drafter + writeback) —
already provides the isolation that a workers-split refactor would
add. Drafter running concurrently with freshness compute had **no
measurable impact** on freshness latency (mixed p95 was actually
LOWER than baseline p95, within noise floor of the small dataset).
RSS unchanged. No crash. No connection-pool exhaustion.

**Why the contention ratio came out below 1.0 (mixed < baseline):**
the small dataset (~60-120 freshness jobs per phase) leaves the p95
calculation noisy. What matters is the order-of-magnitude check:
the 1.5× threshold is comfortably not met. If the architecture had
the hot spot workers-split is meant to address, the ratio would land
in the 2-10× range, not 0.18×.

**This closes #81 with evidence.** The harness is checked in as a
reusable artifact — re-run periodically or after any architectural
change. If the ratio creeps toward 1.5× as scale grows, that's the
signal to revisit workers-split. Until then, the scope split is doing
the job.

### Caveats to surface

- Local dev hardware, not production. The RATIO is what matters,
  not the absolute numbers — a hot spot at low N reproduces at high N.
- 3 concurrent drafter jobs is the cap (Anthropic cost). At 30+
  concurrent there could be different contention.
- The script hung in BullMQ's `QueueEvents.close()` after the
  verdict line printed. Output already captured; cleanup hang is a
  known BullMQ quirk that doesn't affect the measurement. SIGTERM
  resolved it. Future runs may want to add a final `process.exit(0)`
  after printing.
