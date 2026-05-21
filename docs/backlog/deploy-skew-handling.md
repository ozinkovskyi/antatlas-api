# Deploy-skew handling — API ↔ worker version drift

**Status:** **PARTIAL** — code layers 1–3 shipped 2026-05-21. Layers 0 (image-digest pinning) and 4 (PR doctrine) pending platform/process decisions.
**Depends on:** existing `workerHealth.ts` heartbeat, `gitShaShort()` in `@antatlas/shared/utils/processInfo`, `OPS_SLACK_WEBHOOK_URL` env var.
**Incident this addresses:** local-dev session 2026-05-21 — restarting only the API (after a same-commit code change) left worker on the previous gitSha. The amber "Updates may be delayed" pill stayed up indefinitely with no automatic recovery and no alert; clearing required two manual restarts. Same failure mode in prod = silent outage during rolling deploy.

## Background

API and worker are separate Node processes. Each reads `.git/HEAD` once at boot (via `gitShaShort()` cached for the process lifetime — see `packages/shared/src/utils/processInfo.ts:23`) and reports that SHA:
- API reports it at `GET /api/v1/health/worker` → `api.gitSha`.
- Worker writes it every 30 s into `redis:antatlas:worker:health` (TTL 90 s) → `worker.gitSha`.

The dashboard polls the endpoint, compares the two, renders:
- match → nothing (silent)
- mismatch → 🟡 `Updates may be delayed`
- worker key missing → 🔴 `Updates paused`
- mismatch >10 min → 🔴 `Updates falling behind` (escalated)

A real prod rolling deploy creates a transient mismatch (~1–2 min). A botched deploy creates a permanent one. The latter is what we have to recover from.

## Risks of operating under sustained skew

In rough order of severity:

1. **BullMQ payload-shape drift** — API enqueues a job with a new field the worker doesn't read, or worker writes a record using a new column the API can't deserialize. Symptom: jobs fail with `TypeError: Cannot read properties of undefined`.
2. **Prisma schema drift** — API expects a column the worker hasn't migrated to, or vice versa. Symptom: 500s on API requests, or worker crashes loop.
3. **Routing logic drift** — API sends to a new queue the worker doesn't subscribe to. Symptom: silent backlog; queue grows without being drained.
4. **Behavioral drift** — same input produces different output on each side. Symptom: data inconsistency that's hard to attribute to a deploy.

Layers 0–2 prevent these; layer 1 recovers from them when prevention fails.

## Layer 0 — Prevention: image-digest pinning (80% of value, NOT shipped here)

Deploy both processes from the **same immutable image reference**. Without this, every layer below is a band-aid for "shouldn't have happened in the first place".

The exact recipe depends on platform. Concrete:

### fly.io
```toml
# fly.toml — separate process groups, single image
[processes]
  api    = "node packages/api/dist/index.js"
  worker = "node packages/worker/dist/index.js"
```
```bash
fly deploy --strategy=bluegreen
```
Both process groups rebuild from the same Dockerfile and ship as one machine update — no skew window beyond the boot cycle.

### Kubernetes (ArgoCD / Flux)
```yaml
# Both Deployments reference the same digest, NEVER :latest.
spec:
  template:
    spec:
      containers:
        - name: api
          image: registry.example.com/antatlas@sha256:abc1234...
```
ArgoCD's image-updater watches the registry, computes a single digest per release, and updates both Deployments in one sync. The replicas turn over via a rolling strategy that finishes both groups before declaring the release done.

### Railway / Render
Each service deploys independently. Best you can do:
- Configure both services to deploy from `main` branch.
- Trigger them in lockstep via a single CI job (GitHub Actions: `jobs.deploy.needs.api`, `jobs.deploy.needs.worker`).
- Skew window remains (per-service deploy time) but is bounded and predictable.

### Single-binary alternative
If skew prevention turns out to be operationally hard (multi-platform deploys, third-party hosting), collapse API + worker into one Node process started via a single entrypoint that boots both. Worker becomes a child of API. This is what Vercel/Sidekiq-style deployments do — eliminates the skew axis entirely. Trade-off: shared CPU/memory; harder to scale them independently.

## Layer 1 — Worker self-exit watchdog (SHIPPED)

**Files:**
- `packages/worker/src/skewWatchdog.ts` — state machine + poll loop.
- `packages/worker/src/index.ts:243-263` — boot wiring + shutdown hook.
- `packages/worker/src/config.ts:46-69` — env vars.

**Env vars (off by default):**
- `ENABLE_DEPLOY_SKEW_WATCHDOG=true` — opt-in.
- `SKEW_TOLERANCE_SECONDS=300` — how long sustained skew is tolerated (5 min default; min 60).
- `SKEW_CHECK_INTERVAL_SECONDS=60` — poll cadence (min 15).
- `API_HEALTH_URL=http://localhost:3001` — where the worker hits `/api/v1/health/worker`.

**Behavior:** when sustained skew exceeds tolerance, the watchdog calls `process.exit(1)`. The orchestrator (k8s pod, fly machine, systemd unit) restarts the worker from the current image, which re-reads `.git/HEAD`/baked-in SHA and rejoins the API's version.

**Why not restart the API too.** API restarts disrupt all in-flight HTTP requests; the worker restart only disrupts BullMQ jobs (which retry). Cost of running on a slightly-older API for a few extra minutes < cost of dropping user requests.

**Why 5 min tolerance.** Typical rolling deploy completes in 1–2 min. 5 min gives 2.5× headroom to avoid dead-loop restarts during legitimate deploys. Tune empirically — start with off + alerts on (Layer 2), observe baseline skew duration, then enable watchdog.

**Tests:** `packages/worker/src/__tests__/skewWatchdog.test.ts` covers stable-match / persistent-skew-exits / skew-clears-before-tolerance / fetch-failure-not-skew / stop-cancels-loop / exit-fires-once.

## Layer 2 — Slack alert on first observation (SHIPPED)

**Files:**
- `packages/api/src/services/opsAlerts.ts` — Slack notifier + in-process dedupe.
- `packages/api/src/routes/health.ts:81-130` — fires alert on first mismatch per episode.
- `packages/api/src/config.ts` — adds `OPS_SLACK_WEBHOOK_URL` (already used by retention reaper in worker).

**Behavior:**
1. On every `/api/v1/health/worker` request, if `worker.gitSha !== api.gitSha` AND we haven't fired an alert for this exact pair yet → POST to Slack.
2. When SHAs match again, the dedupe key resets.
3. A future re-mismatch (e.g. same skew direction back after a flapping deploy) fires a fresh alert.

**No-op when `OPS_SLACK_WEBHOOK_URL` is unset.**

**Alert payload** includes both SHAs, observation timestamp, and a link back to this doc as a runbook entry-point.

**Tests:** new cases in `packages/api/src/__tests__/routes/health.test.ts` cover skewSince transitions; mocking the Slack POST is left to the integration layer (the dedupe is testable via skewSince state alone).

## Layer 3 — UI escalation 🟡 → 🔴 (SHIPPED)

**Files:**
- `packages/api/src/routes/health.ts` — adds module-scope `SKEW_SINCE` + emits `skewSince` ISO timestamp in the response.
- `antatlas-app/src/hooks/useFreshness.ts` — surfaces `skewSince` in `WorkerHealthResponse`.
- `antatlas-app/src/pages/FreshnessPage.tsx:396-450` — branches: if `Date.now() - skewSince > 10 min` → red "Updates falling behind" with runbook-style copy.

**Why 10 min.** Worker watchdog (Layer 1) fires at 5 min. 10 min = "watchdog had its chance and didn't recover". Anything past that is manual-intervention territory.

**Backward-compat:** if `skewSince` field is absent (older API build), the UI falls back to amber. Tests verify this.

## Layer 4 — PR doctrine (NOT shipped — process change)

For each PR that touches a BullMQ payload shape (`packages/shared/src/types/jobs.ts`) or a Prisma column (`packages/shared/prisma/schema.prisma`), the author should document the rollout in the PR description:

> **Rollout plan**
> - [ ] PR 1 (this one): adds field as **optional**, both producer and consumer handle missing/present.
> - [ ] PR 2 (after deploy of PR 1): producers always write the new field.
> - [ ] PR 3 (after observation window): consumers stop reading the old field.
> - [ ] PR 4 (optional cleanup): drop the old field from the schema.

This makes "is this a wire-format / schema change?" a routine PR-checklist question rather than a forgotten consideration. To enforce, add the question to `.github/PULL_REQUEST_TEMPLATE.md` (the repo doesn't have one today — that's the actual work item under this layer).

## Operator runbook — when 🔴 "Updates falling behind" appears

1. **Check `/api/v1/health/worker`** — `curl https://<api>/api/v1/health/worker | jq`. Compare `api.gitSha` vs `worker.gitSha`. Confirm `skewSince` is older than ~10 min.
2. **Check deploy manifest pinning** — fly.toml / k8s manifest. Are both services referencing the same image digest? If not, fix and redeploy.
3. **Force-restart the lagging side** — usually worker. Whichever side has the **older** SHA is the one to restart:
   ```bash
   # fly.io
   fly machine restart -a antatlas <worker-machine-id>
   # k8s
   kubectl rollout restart -n antatlas deployment/worker
   # systemd
   systemctl restart antatlas-worker
   ```
4. **Verify pill clears within 30 s** of the restart completing — dashboard `useWorkerHealth` polls every 5 s.
5. **If it does NOT clear:** the auto-restarted process is reading the OLD image (orchestrator pulled `:latest` which is stale). Re-tag the image to current digest and re-deploy.
6. **Post-incident:** check Slack `OPS_SLACK_WEBHOOK_URL` channel for the alert message — confirms the alert fired (or didn't, which is its own bug).

## Acceptance criteria for closing this backlog item

- [x] Layer 1: skewWatchdog.ts + 8 unit tests green.
- [x] Layer 2: opsAlerts.ts + Slack alert on first mismatch per episode (no-op when webhook unset).
- [x] Layer 3: skewSince surfaced through the entire stack (API → hook → page) + 3 escalation tests green.
- [ ] **Layer 0**: deploy manifest pins image digest (fly.toml / k8s.yaml committed to repo, NOT `:latest`).
- [ ] **Layer 4**: `.github/PULL_REQUEST_TEMPLATE.md` contains the wire-format rollout checklist.

The two unchecked items depend on platform + process decisions (which platform are we deploying to? what's our PR review workflow?). They're tracked here so the next person picking this up has the full context.

## Related files

- `packages/shared/src/utils/processInfo.ts:23` — `gitShaShort()` (boot-time cache; reads `.git/HEAD`).
- `packages/worker/src/workerHealth.ts` — 30 s heartbeat with 90 s Redis TTL.
- `packages/api/src/routes/health.ts:81` — the endpoint behind it all.
- `antatlas-app/src/pages/FreshnessPage.tsx:376-450` — the three pill branches.
