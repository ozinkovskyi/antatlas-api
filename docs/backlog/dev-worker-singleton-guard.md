# Dev worker — singleton guard against orphan round-robin

**Status:** Backlog — P0 dev hygiene (silently corrupts telemetry).
**Effort estimate:** 4h (P0) + 4h (P1 endpoint+watchdog) + 4h (P2 UI pill) = ~1.5d full.
**Depends on:** nothing — `workerHealth.ts` heartbeat primitive already exists; reuse.

---

## The finding

BullMQ `new Worker(queueName, handler, { connection })` registers as a consumer on a Redis-backed queue. Multiple worker processes pointed at the same Redis transparently round-robin jobs — that's the standard scale-out pattern. In **dev** with no orchestrator enforcing single-version, this becomes the failure mode the user's `feedback_orphan_process_hygiene` memory describes: "half your fixes will appear to not work because half the jobs hit a pre-fix worker."

Observed evidence (2026-05-26): `pgrep -fl 'node.*dist/index'` returned two live workers:
- pid 59682 (booted today on gitSha `05f3680`)
- pid 17816 (3-day-old orphan from a `pnpm dev:worker` watch session at gitSha unknown — its logs go to a long-closed terminal stdout, not `.logs/worker.log`)

A `generateDocs` job (#27) ran on the orphan, completing in ~5 min. The `/api/v1/health/worker` endpoint at `packages/api/src/routes/health.ts:101` only sees the LAST heartbeat writer (single key `antatlas:worker:health` per `processInfo.ts:60`) and reports a clean `match: true` — both workers happen to share the same gitSha by coincidence, but if they didn't, the API would have no visibility either way.

The lying `CLAUDE.md:15` reference to `pnpm dev:restart` (script doesn't exist in `package.json`) gives operators a false sense that "the canonical fix" works. It doesn't. Manual `pkill` is the real path today.

### Why this matters NOW

A1 (Anthropic prompt caching, shipped same day in commit `4e8c9e1`) writes `cacheReadInputTokens` and `cacheCreationInputTokens` to `DrafterRunLog`, surfaced via `/api/v1/diagnostics/drafter-outcomes?since=7d`. With one current worker tagging `cache_control` and one orphan NOT tagging it, the metric reads ~0.5 by accident. Operators conclude "Anthropic caching is weak" when reality is "half our writes don't have cache_control." The brand-new diagnostics endpoint becomes a liar in the exact dev environment where we'd validate it.

## Proposed fix

Three layers — P0 (load-bearing), P1 (observability), P2 (UX).

### P0 — Boot-edge guard

New file `packages/worker/src/workerSingletonGuard.ts` (~50 lines). At process boot, BEFORE the `new Worker(...)` calls in `packages/worker/src/index.ts:97`:

```ts
const KEY_PREFIX = "antatlas:worker:active:";
const KEY_TTL_SEC = 90;

export async function assertSoleWorker(redis: Redis, logger: Logger): Promise<void> {
  const myPid = process.pid;
  const mySha = gitShaShort();
  const keys = await redis.keys(`${KEY_PREFIX}*`);
  const conflicts: Array<{ pid: number; sha: string }> = [];
  for (const key of keys) {
    const pid = parseInt(key.slice(KEY_PREFIX.length), 10);
    if (!Number.isFinite(pid) || pid === myPid) continue;
    try { process.kill(pid, 0); } catch { continue; }   // liveness — skip dead pids
    const sha = (await redis.get(key)) ?? "unknown";
    if (sha !== mySha) conflicts.push({ pid, sha });
  }
  if (conflicts.length > 0) {
    logger.error({ mySha, conflicts }, `Refusing to start — ${conflicts.length} other worker(s) on mismatched gitSha. Kill first: kill ${conflicts.map((c) => c.pid).join(" ")}`);
    process.exit(2);   // exit code 2 = "operator action required"
  }
  await redis.set(`${KEY_PREFIX}${myPid}`, mySha, "EX", KEY_TTL_SEC);
}

export async function releaseSoleWorker(redis: Redis): Promise<void> {
  await redis.del(`${KEY_PREFIX}${process.pid}`);
}
```

Reuses the existing `redis` singleton from `packages/worker/src/orgLock.ts:6`. SIGTERM handler at `index.ts:286+` calls `releaseSoleWorker` next to `releaseAllHeldLocks`. Existing `writeHealthSnapshot` at `workerHealth.ts:77-89` refreshes the per-pid key every 30s (no new timer).

### P0 — `dev:restart` script + CLAUDE.md fix

Add to `package.json` scripts:
```json
"dev:restart": "pkill -TERM -f 'packages/(api|worker)/dist' || true ; sleep 3 ; pnpm restart"
```

Update `CLAUDE.md:15` to reflect actual behavior + mention the guard:
> `pnpm dev:restart` — kills all api/worker dist processes (orphan or tracked), waits 3s for SIGTERM cleanup, then `pnpm restart`. The boot guard (`workerSingletonGuard.ts`) refuses to start when another worker is on a different gitSha — a clean kill is required first.

### P1 — Per-pid heartbeat + endpoint shape

Promote `antatlas:worker:active:${pid}` from gitSha-only string to full `WorkerHealthRecord` JSON. Endpoint `/api/v1/health/worker` returns `workers: WorkerHealthRecord[]` and `multiWorker: boolean`. Keep `worker: WorkerHealthRecord | null` for back-compat (= first element OR null) for one release cycle. `skewWatchdog.ts` extended to alert on `workers.length > 1`.

### P2 — UI pill

`useFreshness.ts` + `FreshnessPage.tsx` render a red "Multiple workers detected" pill on `workers.length > 1 OR any pair has mismatched gitSha`. Click-through shows offending pids + the kill command.

## Expected impact

- **Eliminates the orphan failure class at the boot edge.** A second worker on a different gitSha cannot pick up jobs; `exit(2)` happens BEFORE BullMQ Worker registration.
- **Unblocks A1 telemetry validity.** `cacheHitRate` will reflect actual code behavior, not 50% poisoning.
- **Replaces operator hygiene with mechanical refusal.** No more "did I remember to kill the watch process?"
- **UI surfaces the issue BEFORE it bites.** With P1+P2, the dashboard pill flags multi-worker state during a normal poll cycle — operators see it without grepping.

## Risk

| Risk | Mitigation |
|---|---|
| `process.kill(pid, 0)` liveness check unreliable across Linux user-namespaces / Docker | Local-dev-only fix. Production uses k8s pod orchestration where the guard is unnecessary. Document scope in this file. |
| Two workers start simultaneously, neither sees the other's key on first scan | Both writes are `SET EX`, idempotent; the next heartbeat tick (30s later) catches the collision. Acceptable dev-only window. |
| `process.exit(2)` looks like a crash to a process supervisor | Log message explicitly says "Refusing to start" + lists the kill command. Distinct from unhandled-exception 1. Service.sh `start_service` already verifies liveness 2s after spawn; will report failure clearly. |
| Removing legacy `WORKER_HEALTH_KEY` reads breaks dashboard mid-deploy | P1 keeps BOTH reads for one release cycle (deprecate, don't delete). |

## Verification

- **Unit test** (`packages/worker/src/__tests__/workerSingletonGuard.test.ts`, new): mock ioredis + `process.kill`, three cases — (a) no conflicts → key written, no exit; (b) live conflict with different sha → `process.exit(2)` called, conflict-list logged; (c) stale key with dead pid → no false-block, key written.
- **Integration**: spawn 2 worker subprocesses with different `GIT_SHA` env overrides → second exits code 2 within ~1s; `bull:*:active` sets show no jobs picked up by the refused process.
- **Manual sanity**: kill today's orphan pid 17816, run `pnpm dev:restart`, confirm fresh worker boots clean. Start a second worker via raw `nohup node ... dist/index.js` with a stale `GIT_SHA` env, confirm `exit(2)` within 1s.
- **Doc reality**: `grep -n "dev:restart" CLAUDE.md` matches `grep -n "dev:restart" package.json` (script exists AND is referenced consistently).
- **After P1**: `curl /api/v1/health/worker | jq '.workers | length'` shows ≥1 for each live worker process.
- **After P2**: pill renders only when `workers.length > 1` — verify by spawning a fake duplicate via test script.

## Out of scope

- Production orchestration (k8s rolling deploys handle multi-version periods natively via the orchestrator).
- BullMQ worker-tag scoping (jobs only consumable by workers with matching deploy tag) — over-engineered for a dev hygiene fix; revisit only if multi-version mixing becomes a prod concern.
- File-lock approach (`flock /tmp/antatlas-worker.lock`) — equivalent to the Redis guard but uglier; Redis is already in the stack.
- Reaping existing orphan pid 17816 — operator decision; the guard takes effect on the NEXT boot.
