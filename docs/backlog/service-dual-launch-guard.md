# Service.sh — dual-launch guard

**Status:** Deferred. Triggered by a confirmed recurrence in dogfooding.

**Effort:** S (~half day).

---

## Context

During the 2026-05-16 recovery from the S3.4 deploy-skew incident, I
found **two API processes** running simultaneously on the same
machine:

- `pnpm start:api` — `service.sh`-managed, PID tracked in
  `.pids/api.pid`. The one that's "supposed" to be running.
- `pnpm dev:api` — backgrounded by a developer earlier in the day,
  no PID file, just a `pnpm --filter @antatlas/api dev` parent that
  forked a `node --watch` child.

Both tried to bind port 3001. Whichever lost crashed with
`EADDRINUSE`. The winner served traffic — but since the script's
PID file pointed at a DIFFERENT process, every `pnpm stop:api`
killed the wrong one, and the stale process kept serving old code.

S4.2 (verify-bind on start) partially mitigates this: if the new
process crashes from `EADDRINUSE`, the operator now sees the error
loudly instead of a green checkmark. But it doesn't actively detect
the OTHER process — the operator still has to manually `lsof` to
find it.

---

## Why deferred

S4.2 already catches the common failure mode (one of the two
processes crashes, that crash gets reported). The remaining gap —
proactively identifying and stopping the rogue `pnpm dev:api` —
is a once-a-session dev nuisance, not a production reliability
issue. Production deploys don't run `pnpm dev:api`.

The fix is also non-trivial because `pnpm dev:api` spawns a parent
chain (`pnpm` → `node ... --watch` → child node), so killing it
cleanly requires tree-walking, not just `kill -TERM <pid>`.

---

## Implementation sketch (if triggered)

**File:** `antatlas-api/scripts/service.sh` (extend `start_service`)

**Approach 1 — `lsof`-based detection:**

```bash
# Before starting, find any other process bound to or about to bind
# our port. For api, that's :3001; for worker, we use a heuristic
# based on the dist path since workers don't open a public port.
detect_dual_launch() {
  if [[ "$SERVICE" == "api" ]]; then
    local existing
    existing=$(lsof -nP -iTCP:3001 -sTCP:LISTEN -t 2>/dev/null || true)
    if [[ -n "$existing" ]]; then
      echo "✗ port 3001 already bound by PID $existing" >&2
      echo "  (try: kill $existing  OR  lsof -p $existing for context)" >&2
      exit 1
    fi
  else
    # Worker has no public port — find any node process running
    # our dist/index.js path.
    local dist_path="$ROOT/packages/worker/dist/index.js"
    local existing
    existing=$(pgrep -f "$dist_path" || true)
    if [[ -n "$existing" ]]; then
      echo "✗ worker already running (matched dist path): $existing" >&2
      exit 1
    fi
  fi
}
```

Call `detect_dual_launch` from `start_service` before the `nohup`.

**Approach 2 — fingerprint-the-pid:**

After successful start, write not just the PID but also `$$` (the
parent shell) into `.pids/api.pid`. On stop, refuse to kill if the
PID's `ppid` doesn't match (signals it's not our process). More
robust against PID reuse but adds complexity for the rare case.

**Recommendation:** approach 1. Simple, catches the actual failure,
no PID-reuse race.

---

## Acceptance (if implemented)

1. Run `pnpm dev:api` in one terminal. Wait for it to bind 3001.
2. Run `pnpm start:api` in another terminal.
3. Expected: the script exits non-zero immediately with a message
   pointing at the dev process's PID + suggested `kill` command.
   No silent "started" message, no stale PID file written.

---

## Related

- S4.2 (verify-bind) — shipped 2026-05-16. Catches the
  EADDRINUSE crash AFTER start; this ticket catches it BEFORE start.
- `antatlas-api/docs/backlog/refresh-workflow-hardening.md` —
  parent context for the deploy-skew failure modes that motivated
  Sprint S3.
