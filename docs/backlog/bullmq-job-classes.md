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
