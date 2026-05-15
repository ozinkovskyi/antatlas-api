# F3b enablement runbook

**Audience:** AntAtlas ops engineer with prod env access.
**Goal:** Decide whether to flip `ENABLE_CONFLUENCE_DRAFT_WRITEBACK=true` in production, and if so, do it safely.

## Why this is gated

F3a (drafter + diff view + Approve-disabled) ships every change visible to the user. F3b enables the **actual Confluence write-back** — when the user clicks Approve, AntAtlas PUTs a draft revision to their Confluence page.

We do not auto-enable this. The drafter is an LLM, and even with the validator gate (XHTML well-formedness, byte cap, macro absence, Sources-footer subset) there is a residual risk of low-quality drafts. The G1 eval rubric + this readiness check exist to give us hard numbers before any user sees an applied draft.

## GO/NO-GO criteria

All three must be green for 30 consecutive days before flipping.

1. **Drafter accept-rate ≥ 0.65**
   - Numerator: `applied_count + dismissed_with_minor_edits_count`.
   - Denominator: `applied_count + dismissed_with_minor_edits_count + dismissed_reject_count`.
   - "Minor edits" = a manual grader's call from the G1 sample. The script estimates this as `dismissed where dismissedCategory ∈ {wrong-scope, low-confidence}` from the structured reject dropdown (E3).
2. **Drafter validation-failure rate ≤ 0.10**
   - From `drafter.run` log entries: `validation_failure_count / total_runs`.
   - Currently computed by counting B1 outcome `kind=abstained, reason=invalid-output` from worker logs. Will move to a metrics counter post-pilot.
3. **No >24h cumulative drafter outage** in the 30-day window.
   - "Outage" = `drafter.run` log shows `>5%` jobs failing per hour OR no `drafter.run` events for >2h while the queue is non-empty.

## Pre-check sequence

```bash
# 1. Run the readiness script. It exits 0 on GO, 1 on NO-GO.
DATABASE_URL=$PROD_DATABASE_URL \
  node --env-file=.env --loader tsx packages/api/scripts/f3b-readiness.ts --days 30

# 2. Sample N=50 production proposals for manual grading.
DATABASE_URL=$PROD_DATABASE_URL \
  node --env-file=.env --loader tsx packages/api/scripts/sample-prod-proposals.ts --days 30 \
       --out ./f3b-sample.csv

# 3. Open f3b-sample.csv in a spreadsheet, grade each row using
#    docs/runbooks/proposal-drafter-eval-rubric.md, compute the
#    accept-rate manually. If it's within ±0.05 of the script's
#    automated estimate, trust the script. Otherwise investigate.
```

## Flip procedure (when all three are GO)

```bash
# 4. Two engineers present. The author of this commit + an oncall.
# 5. Verify the worker is healthy:
flyctl status -a antatlas-worker

# 6. Set the flag at the platform layer:
flyctl secrets set ENABLE_CONFLUENCE_DRAFT_WRITEBACK=true -a antatlas-api

# 7. The API will roll restarts automatically. Verify the new pods see the flag:
flyctl ssh console -a antatlas-api -C 'env | grep ENABLE_CONFLUENCE'

# 8. Manually approve ONE proposal via the dashboard. Watch:
#    • The row flips to applying immediately.
#    • Within ~10s it flips to applied with a Confluence deep link.
#    • The link resolves to a draft revision in the customer's space.
# If anything off, flip back: `flyctl secrets set ENABLE_CONFLUENCE_DRAFT_WRITEBACK=false`.
```

## Rollback

```bash
flyctl secrets set ENABLE_CONFLUENCE_DRAFT_WRITEBACK=false -a antatlas-api
```

Effect:
- New Approve clicks return 202 with `writebackEnabled: false`; the row sits in `applying` until the reaper sweeps it to `open` after 10 minutes.
- In-flight write-back jobs continue (BullMQ already queued them).
- Frontend `confluenceWritebackEnabled` flips to false on next `/settings/llm-features` poll; the Approve button greys out.

## Post-flip monitoring (first 48h)

Watch these every 4 hours:

- `SourceFetchAudit` rows where `provider='confluence_write'` AND `result='error'`. If >10% in a 4h window, flip rollback.
- `DocUpdateProposal` rows in `applying` for >10m. The reaper (B4) should catch these; if you see them lingering, the reaper isn't running.
- `DocUpdateProposal` rows with `applyError LIKE 'validation-failed:%'`. See "Triaging validation-failed" below — these are draft-quality issues, not Confluence outages.
- User complaints. Any "AntAtlas changed my page" report is a P1.

## Triaging `validation-failed` errors (T2)

A proposal lands in `status='open'` with `applyError='validation-failed:{status}'`
when Confluence v2 `PUT /wiki/api/v2/pages/{id}` returns a 4xx that is NOT
401/403/404/409/429 (those have their own dedicated copy). The truncated
response body is preserved in `applyErrorDetail` (≤8KB) so you can see
exactly what Confluence rejected without re-running the call.

### Common causes (in order of empirical frequency)

1. **Unknown macro placeholder** — Claude generated a `<ac:structured-macro>`
   with a name Confluence doesn't recognize for that space's plugin set.
2. **Unbalanced XHTML** — an unclosed `<span>` / `<p>` / `<div>` in the
   drafted body. Confluence v2 is stricter than v1 about this.
3. **Sentinel residue from L2** — the macro-preservation sentinel
   (`__ANTATLAS_MACRO_N__`) wasn't replaced back into a real macro, so
   Confluence sees orphan placeholder text.

### What to do

- Retry will fail identically — the body is malformed. **Don't loop on
  Retry.** First, look at `applyErrorDetail` in the row's Apply-failed
  panel (collapsed `<details>` block under the copy).
- Force the drafter to regenerate: clear `draftBody` for the proposal
  via SQL — the next drafter run is non-idempotent and produces a fresh
  body. The user can then re-approve.
  ```sql
  UPDATE doc_update_proposals
  SET "draftBody" = NULL, "draftBodyHash" = NULL, "draftedAt" = NULL
  WHERE id = '<proposal-id>';
  ```
- If the same root cause repeats across orgs (e.g. one macro family
  Claude keeps fabricating), it's a drafter-validation gap. File a
  ticket against L2 / per-paragraph mode (L3) with the offending macro
  name; do not loop force-redraft as a workaround.

### NO-GO threshold

If >10% of writeback attempts in any 4h window land in
`validation-failed:*`, treat as a NO-GO for F3b and flip
`ENABLE_CONFLUENCE_DRAFT_WRITEBACK=false`. This is the same threshold
as the generic error rate above — `validation-failed` is a sub-bucket
that may dominate it on launch day.

## Triaging `target-state-blocked` errors (A2)

A proposal lands in `status='open'` with `applyError='target-state-blocked:{state}'`
when the worker reads the target Confluence page's state and finds it is
NOT `current` — it's already a `draft`, or `archived`, or `trashed`.
Detected **before** the PUT, so AntAtlas never mutates Confluence state
in these cases. `applyErrorDetail` carries a Confluence deep link
(`/wiki/pages/viewpage.action?pageId=…`) so the reviewer can resolve
upstream and retry.

### Resolution path by state

- **`target-state-blocked:draft`** — an existing **draft revision**
  sits on top of the published page in Confluence's parallel
  draft-version stream. v2's contract is "draft revisions are always
  version 1" — AntAtlas attempting to write a second draft would either
  fail with HTTP 400 or destroy the user's in-progress work. Detected
  proactively via `GET /pages/{id}?status=draft` before any PUT.
  Resolution: open the link, **publish** the existing draft (if it's a
  previous AntAtlas write the reviewer was happy with), or **discard**
  it via the Confluence UI's draft controls. Then retry approval.
  Note: the published page itself is still `status='current'` — this
  blocker is about the draft revision, not the page's lifecycle.
- **`target-state-blocked:archived`** — page was archived in Confluence.
  Restore it via Confluence's Page History / Restore. Don't attempt to
  write a draft against an archived page — would either fail or
  resurrect a hidden page silently. Then retry.
- **`target-state-blocked:trashed`** — page is in Confluence trash.
  Restore from trash. Same caveat. Then retry.

### Why Retry is hidden in the UI for this family

Retrying without first resolving the Confluence-side state will hit the
exact same state-gate, produce no observable progress, and just burn
audit rows. The UI hides the Retry button entirely for
`target-state-blocked:*` and surfaces an "Open in Confluence ↗" link
instead — the resolution path is **human-in-the-loop**, by design.
AntAtlas does NOT auto-publish or auto-restore (we don't have write
scopes for that, and even if we did, silently overwriting a user's WIP
draft is the wrong product behaviour).

### Tracking query

```sql
-- Tracking query: target-state-blocked share of writeback attempts (24h)
SELECT
  COUNT(*) FILTER (WHERE "errorMessage" LIKE 'target-state-blocked:%') AS blocked,
  COUNT(*) AS total_attempts,
  ROUND(100.0 * COUNT(*) FILTER (WHERE "errorMessage" LIKE 'target-state-blocked:%') / NULLIF(COUNT(*), 0), 1) AS pct
FROM "SourceFetchAudit"
WHERE provider = 'confluence_write'
  AND "createdAt" > now() - INTERVAL '24 hours';
```

A high `target-state-blocked:draft` ratio likely means the previous
sprint of AntAtlas writes piled up unpublished drafts — work with the
customer to publish/discard the queue. A high `archived` ratio means
docs hygiene; not AntAtlas's bug, but worth surfacing back to the
customer.

```sql
-- Tracking query: validation-failed share of all writeback attempts (4h window)
SELECT
  COUNT(*) FILTER (WHERE "errorMessage" LIKE 'validation-failed:%') AS validation_failed,
  COUNT(*) AS total_attempts,
  ROUND(100.0 * COUNT(*) FILTER (WHERE "errorMessage" LIKE 'validation-failed:%') / NULLIF(COUNT(*), 0), 1) AS pct
FROM "SourceFetchAudit"
WHERE provider = 'confluence_write'
  AND "createdAt" > now() - INTERVAL '4 hours';
```

## Open questions for future iteration

- Move the readiness check to an automated cron + Slack alert (currently manual).
- Per-org enablement instead of server-wide (today's flag is global).
- Auto-pause when accept-rate drops below threshold in the trailing 7 days.
