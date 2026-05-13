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
- User complaints. Any "AntAtlas changed my page" report is a P1.

## Open questions for future iteration

- Move the readiness check to an automated cron + Slack alert (currently manual).
- Per-org enablement instead of server-wide (today's flag is global).
- Auto-pause when accept-rate drops below threshold in the trailing 7 days.
