# Architecture & engineering backlog

Living index of deferred work. Each item is a self-contained file with re-open triggers, effort estimate, and proposed fix. Sorted by priority within each tier.

## Refresh pipeline (UX trust)

| Item | Priority | Effort | File |
|---|---|---|---|
| Surface silent job drops to UI (currently "Refreshing…" spins forever) | **P0** | 1d | [refresh-silent-drop-visibility.md](./refresh-silent-drop-visibility.md) |
| Per-stage progress + Cancel button | P1 | 3-5d | [refresh-progress-and-cancel.md](./refresh-progress-and-cancel.md) |
| Incremental linking (only re-link changed pages) | P1 | 2-3d | [refresh-incremental-linking.md](./refresh-incremental-linking.md) |
| Parallelize Confluence space pulls | P2 | 1d | [ingest-parallelize-spaces.md](./ingest-parallelize-spaces.md) |

## Drafter (F3) reliability & UX

| Item | Priority | Effort | File |
|---|---|---|---|
| Switch Claude to streaming API (eliminates timeout class, enables progress) | P2 | 3-5d | [drafter-streaming.md](./drafter-streaming.md) |
| Per-paragraph drafter mode (L3 — patch-based output) | Backlog (deferred) | 5d | [drafter-per-paragraph-mode.md](./drafter-per-paragraph-mode.md) |
| ~~max_tokens=2000 truncation~~ | RESOLVED 2026-05-14 | — | [drafter-max-tokens-truncation.md](./drafter-max-tokens-truncation.md) |

## Drafter (F3) performance

| Item | Priority | Effort | File |
|---|---|---|---|
| Anthropic prompt caching on the system prompt | P1 | 4h | [drafter-prompt-caching.md](./drafter-prompt-caching.md) |
| Parallelize pre-LLM I/O (consent + ledger + evidence + body fetch) | P1 | 1d | [drafter-parallel-pre-llm-io.md](./drafter-parallel-pre-llm-io.md) |
| Per-proposal lock granularity (replace org-wide `PROPOSAL_PIPELINE_SCOPE`) | P1 | 3-5d | [drafter-per-proposal-lock.md](./drafter-per-proposal-lock.md) |
| Small-wins bundle (addBulk enqueue + parallel writeback GETs + macro dedup) | P2 | 4h | [drafter-small-wins-bundle.md](./drafter-small-wins-bundle.md) |

## Concurrency primitives

| Item | Priority | Effort | File |
|---|---|---|---|
| Exponential backoff + jitter in runWithOrgLock | P2 | 4h | [lock-backoff-jitter.md](./lock-backoff-jitter.md) |
| Split BullMQ workers by job-duration class (short/medium/long) | P3 | 1-2w | [bullmq-job-classes.md](./bullmq-job-classes.md) |

## Dev environment hygiene

| Item | Priority | Effort | File |
|---|---|---|---|
| Worker singleton boot guard (refuse orphan round-robin) | **P0** | 4h (P0) + 1d (P1+P2) | [dev-worker-singleton-guard.md](./dev-worker-singleton-guard.md) |

## Investigation / hygiene

| Item | Priority | Effort | File |
|---|---|---|---|
| Find upstream source of `\\nINSERT 0 1` payload corruption | P3 (mitigated) | 1-3d | [bullmq-corrupt-payload-source.md](./bullmq-corrupt-payload-source.md) |
| Coverage-gaps pilot followups | P2 | — | [coverage-gaps-pilot.md](./coverage-gaps-pilot.md) |
| Impact commit-type flow audit | P2 | — | [impact-commit-type-flow-audit.md](./impact-commit-type-flow-audit.md) |

---

## Reading order if you're picking what to do next

0. **Ship `dev-worker-singleton-guard.md` immediately** — orphan worker round-robin silently poisons every metric the other items will produce. Cheapest P0 (4h for the boot-guard layer alone); blocks meaningful before/after measurement of all drafter perf items below.
1. **Ship `refresh-silent-drop-visibility.md`** next — the 2026-05-14 scope-split fix is invisible without it. Cheapest 1-day item with highest trust impact.
2. Then `refresh-progress-and-cancel.md` — completes the UX trust loop on refresh.
3. Then `drafter-streaming.md` — biggest architectural win for the drafter; unlocks mid-flight progress + cancel without a separate effort.
4. `drafter-prompt-caching.md` — cheapest drafter perf win (4h, ~25-30% input-token savings); ship before the rest of the drafter perf tier so its impact is measurable on top.
5. `drafter-parallel-pre-llm-io.md` — 1-day standalone latency cut (~500-1500ms per draft).
6. `drafter-per-proposal-lock.md` — biggest throughput win for batched orgs (~3× faster); ship after the prompt-cache lands so before/after metrics are clean.
7. `drafter-small-wins-bundle.md` — fold into any of items 4-6 as opportunistic cleanup; not worth its own PR.
8. `refresh-incremental-linking.md` and `ingest-parallelize-spaces.md` are independent perf wins; sequence as capacity allows.
9. `lock-backoff-jitter.md` after silent-drop-visibility ships (so longer waits aren't user-hostile).
10. `bullmq-job-classes.md` is the big architectural refactor — only when production telemetry says we need it.

## How to add a new backlog item

Use the existing files as templates. Required sections:
- Status (Backlog / RESOLVED / DEFERRED)
- Effort estimate
- Depends on
- The finding (what's wrong, with file:line)
- Proposed fix (concrete, with sketches if non-obvious)
- Verification (how we'd know it worked)
- Re-open trigger (when to revisit) — for deferred items

Add the row to the appropriate table above.
