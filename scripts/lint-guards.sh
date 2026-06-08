#!/usr/bin/env bash
# ATL-048 — Structural lint guards that ESLint can't express compactly.
#
# Two invariants from ATL-046 + ATL-047:
#   1. Every BullMQ producer flows through `enqueue()` (queue.add(JOBS.X)
#      outside `packages/shared/src/queue/enqueue.ts` is a bug).
#   2. Every worker logger flows through `lib/logger.ts` (bare `pino({...})`
#      outside that file is a regression).
#
# Each check exits with `failures=N` accumulated; we report all findings
# then exit 1 if any fired. Run as `bash scripts/lint-guards.sh` from the
# antatlas-api repo root; wired into root `pnpm lint`.

set -u
shopt -s nullglob
export LC_ALL=C

cd "$(dirname "$0")/.." || exit 2

failures=0

# ----- Guard 1: queue.add(JOBS.X) outside the enqueue wrapper -----
# Matches any identifier ending in "Queue.add(" — covers freshnessQueue,
# githubQueue, llmQueue, etc. Skips the wrapper file itself + tests.
echo "[lint-guards] Checking: no queue.add(JOBS.…) bypassing enqueue()"
guard1=$(grep -rEn '\b[a-zA-Z_]+Queue\.add\(' \
  packages/api/src packages/worker/src 2>/dev/null \
  | grep -v 'packages/shared/src/queue/enqueue.ts' \
  | grep -v '__tests__' || true)
if [[ -n "$guard1" ]]; then
  echo ""
  echo "  ❌ Producer site bypasses the enqueue() wrapper:"
  echo "$guard1" | sed 's/^/    /'
  echo ""
  echo "  Fix: import { enqueue } from \"@antatlas/shared\" and call"
  echo "       enqueue(queue, JOBS.X, payload, { request | parentJob | parentRequestId })."
  echo ""
  failures=$((failures + 1))
fi

# ----- Guard 2: bare pino({...}) outside lib/logger.ts -----
# Matches `pino({` (instantiation). Skips lib/logger.ts (the only legit
# call site) + tests. Doesn't fire on `pino.stdSerializers` etc.
echo "[lint-guards] Checking: no bare pino({…}) outside lib/logger.ts"
guard2=$(grep -rEn '\bpino\(\{' \
  packages/api/src packages/worker/src packages/shared/src 2>/dev/null \
  | grep -v 'packages/worker/src/lib/logger.ts' \
  | grep -v 'packages/shared/src/logging/logger.ts' \
  | grep -v '__tests__' || true)
if [[ -n "$guard2" ]]; then
  echo ""
  echo "  ❌ Bare pino instantiation bypasses the shared factory:"
  echo "$guard2" | sed 's/^/    /'
  echo ""
  echo "  Fix: replace with baseLogger(name) (worker) or createLogger(name) (api/shared)."
  echo "       Both apply REDACT_PATHS automatically."
  echo ""
  failures=$((failures + 1))
fi

# ----- Guard 3: refreshLifecycle.finish(…, "done") outside computeFreshness.ts -----
# Architectural invariant from ADR-006: a refresh chain has ONE terminal
# "done" writer, and that writer is computeFreshness.ts (the last hop in
# both the GitHub-side and Confluence-side parallel chains). Any other
# file that calls finish(…, "done") will race with computeFreshness on a
# shared sync_jobs row, prematurely close it, and silently kill the
# parallel chain — exactly the 2026-06-08 cc_app incident.
echo "[lint-guards] Checking: only computeFreshness.ts calls finish(…, \"done\")"
guard3=$(grep -rEn 'refreshLifecycle\.finish\([^)]*"done"' \
  packages/api/src packages/worker/src packages/shared/src 2>/dev/null \
  | grep -v 'packages/worker/src/jobs/computeFreshness.ts' \
  | grep -v '__tests__' \
  | grep -v '// ' || true)
if [[ -n "$guard3" ]]; then
  echo ""
  echo "  ❌ Non-terminal-hop file calls finish(…, \"done\"):"
  echo "$guard3" | sed 's/^/    /'
  echo ""
  echo "  ADR-006 invariant: only computeFreshness.ts (the chain's terminal"
  echo "  hop) may write \"done\" on a sync_jobs row. Other hops should"
  echo "  advance(syncJobId, <stage>) and dispatch the next hop. See the"
  echo "  ingestConfluence.ts:407 fix from the 2026-06-08 incident."
  echo ""
  failures=$((failures + 1))
fi

# ----- Summary -----
if (( failures > 0 )); then
  echo "[lint-guards] FAIL: $failures guard(s) tripped."
  exit 1
fi

echo "[lint-guards] OK"
