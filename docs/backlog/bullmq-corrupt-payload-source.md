# BullMQ corrupt-payload source — root-cause investigation

**Status:** **RESOLVED 2026-05-14** — source identified as external/manual ops (no in-repo code path can produce this); defensive enqueue guard shipped to prevent future programmer regressions.
**Original incident:** 2026-05-13 sprint, while restarting the worker post-L2.
**Resolution effort:** ~1h investigation + ~30min guard + tests.
**Depends on:** nothing — fully closed.

## 2026-05-14 Investigation findings

Exhaustive search for the source of the `\nINSERT 0 1` corruption:
- `grep -rn "psql"` across all `.ts`/`.js`/`.sh` in the repo → **0 hits** outside of this backlog doc.
- `grep -rn "child_process"` / `execSync` / `exec(` → **0 hits** that could pipe psql stdout.
- `git log -S "psql"` and `git log -S "INSERT 0 1"` across all branches → **0 commits** that introduced or removed psql usage.
- `git log --diff-filter=D` for deleted files mentioning psql/sync → **0 hits**.
- All 5 `githubQueue.add(JOBS.INGEST_REPOS, ...)` call sites use Prisma return values (e.g. `syncJob.id`) — no string concatenation, no shell invocation.

**Conclusion:** the corruption did NOT originate from current or historical code in this repo. The most plausible explanation is a manual operator action during the L2 sprint — running something like:
```bash
SYNC_ID=$(psql "$DATABASE_URL" -c "INSERT INTO sync_jobs ... RETURNING id")
redis-cli RPUSH "bull:github-ingestion:wait" "{\"syncJobId\":\"$SYNC_ID\",...}"
```
…where `$SYNC_ID` captures the UUID + trailing `\nINSERT 0 1` because the operator didn't pass `-t -A` to suppress psql formatting.

## Defensive guard (shipped 2026-05-14)

`packages/api/src/services/queue.service.ts` now exports `validateIngestReposPayload(payload)` + `InvalidJobPayloadError`. The guard targets the SPECIFIC corruption signature (`\n<SQL_VERB> <digits>` where verb ∈ {INSERT, UPDATE, DELETE, SELECT, COPY, MERGE}) rather than enforcing strict UUID shape. Trade-off:
  • Strict UUID shape would force every test fixture to use real UUIDs everywhere — high friction.
  • The corruption signature is unique and unambiguous. Detecting it catches the exact bug class.
  • The guard does NOT catch external manual ops (operators can bypass `validateIngestReposPayload` by talking to redis directly). It IS a floor against future programmer regressions where someone reads `.command` from a pg QueryResult instead of `.rows[0].id`.

All 5 enqueue sites for `INGEST_REPOS` now call the validator before `githubQueue.add(...)`:
- `routes/repos.ts` (manual single-repo sync)
- `routes/github.ts` (OAuth callback, sync-repos endpoint, webhook installation_repositories event)
- `routes/settings.ts` (manual full-sync trigger)

Tests: 12 new tests in `__tests__/services/queue.service.test.ts` covering happy paths, the historical bug signature, broader SQL-verb matching, non-misfiring on prose containing "INSERT", and bounded error message size.

---

## Original investigation plan (kept for reference)

---

## Why this exists

During the L2 retry sprint we found `bull:github-ingestion:202` had a Postgres command output blob spliced into its payload:

```
{"orgId":"32a1d3f1-...","installationId":128708832,"repoIds":["1a9c..."],"syncJobId":"a3b95883-01c1-419b-b6a4-47188dc10968
INSERT 0 1"}
```

The literal `\nINSERT 0 1` is what `psql` prints after a successful INSERT. Something in the codebase is using the textual output of a `psql` call (or a stream wrapping it) where it should be using the row's actual UUID, then enqueuing that string as a BullMQ payload.

**T3 mitigated the symptom** — the rewritten purge script can clean these up safely. But the source is still writing corrupt payloads into Redis, which:
1. Will keep blocking queue processing until each one is purged.
2. Means some upstream call site is silently mishandling a Postgres result.
3. Is dangerous in any path where the affected job needs to actually run (the data is wrong, not just unparseable — `syncJobId` is a UUID, not a Postgres status string).

The bug was last observed on `github-ingestion` queue, on a job that enqueues with `{ orgId, installationId, repoIds, syncJobId }`. The `syncJobId` was the corrupted field.

---

## Investigation plan (sketch)

### Step 1 — Identify the enqueue site

The corrupt job was on `github-ingestion`. Find every site that adds jobs to that queue:

```bash
grep -rn "QUEUES.GITHUB_INGESTION\|\"github-ingestion\"" packages/api/src packages/worker/src
```

Cross-reference with sites that populate `syncJobId` — that field is suspicious because it's the one with the garbage. Likely candidates: any script or route that creates a `GitHubSync` record and then enqueues a follow-up job using the new row's id.

### Step 2 — Spot the bad string-substitution pattern

Look for shell/bash `psql` invocations whose stdout is captured and reused — that's where `INSERT 0 1` could leak in. Also look for any Node-side use of `pg`'s `pool.query()` result where someone reads `.command` instead of `.rows[0].id`. The fingerprint is "we used the wrong field of the QueryResult, and it happened to stringify cleanly enough to slip past a runtime check."

Pattern to grep for:
```bash
grep -rn "INSERT 0\|UPDATE [0-9]\|\.command\b" packages/api/scripts packages/worker/src
```

If we find a `psql ... | xargs` or similar in any operator script that enqueues — that's the smoking gun.

### Step 3 — Time-bound check

The corrupt job was created with a `timestamp` field we can read:

```bash
redis-cli HGET bull:github-ingestion:<id> timestamp
```

Convert that to a wall-clock time, then check `git log --since=...` and any operator scripts that ran in that window (logs in `.logs/`). The corruption likely traces to a specific manual operator action — maybe one of the cc_api seeding scripts in `packages/api/scripts/`.

### Step 4 — Reproduce + fix

Once the site is identified:
- Write a regression test that asserts the field is a UUID (or the expected shape), not raw command output.
- Patch the call site to read the correct column.
- If multiple sites share the bug, factor out a helper that takes a `QueryResult` and returns the id explicitly.

### Step 5 — Add a defensive lint at the BullMQ enqueue boundary

Optional but worth considering: add a runtime check in the worker's `Queue.add()` wrappers (if we have one) that the payload's UUID-typed fields parse as UUIDs. Fails fast at enqueue rather than at dequeue. Trade-off: this hides a class of bugs at runtime that we'd rather see in tests; only do it if we conclude the source is genuinely hard to locate.

---

## Files likely involved

| Likely | Path | Why |
|---|---|---|
| Yes | `packages/api/scripts/` | Operator scripts that enqueue against `github-ingestion`. Several were added during the L2 retry sprint; one of those may have been the seed of this corruption. |
| Yes | `packages/api/src/routes/github.ts` | Webhook handler enqueues `github-ingestion` jobs. |
| Maybe | `packages/worker/src/jobs/ingestRepos.ts` | Could re-enqueue follow-up jobs with values it parsed wrong. |
| Maybe | Any shell `.sh` in `scripts/` that pipes psql to xargs | Classic vector for this bug. |

---

## Re-open trigger

Re-open if **any** of these fires:

- A second corrupt job appears in any queue (T1's logging will surface this — abstain reason `invalid-output` accompanied by a parser error of "Bad control character at position N" inside a payload).
- A queue-blockage incident requires the operator to run T3's purge script in prod.
- An audit of `psql` shell-outs / `QueryResult.command` access turns up a likely vector.

Until then: T3's purge script is the safety net. Operators have a documented way to clean up; the underlying bug just delays getting caught.

---

## Trust-model note

Whatever fix lands here must NOT log or persist the corrupted payload as a sample — the payload may contain customer IDs (orgId, installationId, repoIds were present in the cc_api incident). Fix the bug, write a test that exercises the bad code path with a fixture, do not commit the actual corrupt blob to the repo.

---

## Out of scope even if re-opened

- Auto-purge on worker startup. Operator-only by design; auto-purge would mask bugs that should fail loud.
- Switching off BullMQ entirely. The bug is in our code, not in BullMQ.
- A scheduled cron that runs the purge script. Same reason — operator-only.
