# Proposal-drafter eval rubric

**Purpose:** Score drafter-produced proposal bodies against a 3-bucket scale so the F3b enablement decision (G2) has hard numbers rather than vibes. Used by:

- Manual reviewers grading the bi-weekly prod sample (`scripts/sample-prod-proposals.ts`).
- The CI regression fixtures (`packages/worker/src/__tests__/evals/proposalDrafter/`).

## Buckets

### 1. Accept-without-edits

The drafter's body is correct, complete, and ready to publish as a Confluence draft revision.

**Concrete signals:**
- Every code-side change (renamed endpoint, new field, removed handler) is reflected in the body.
- No invented facts (no signal IDs that don't exist, no endpoint paths that don't exist in code).
- Sources footer exists and references only IDs from the input signal/event set.
- No `<ac:*>` macros stripped — drafter should have abstained instead.
- Paragraph structure preserved where the meaning didn't change.

### 2. Accept-with-minor-edits

The body is mostly right but needs **≤3 sentence-level changes** before publishing.

**Concrete signals:**
- Tone or terminology drift (`endpoint` vs `API`, `service` vs `microservice`).
- One or two sentences need rewording without changing meaning.
- A code example is structurally correct but uses an older variable name.
- A `<code>` block formatted as `<pre>` (or vice versa) — pure presentation.

### 3. Reject

The body either invents facts, misses what changed, or strips meaningful structure.

**Concrete signals:**
- Drafter wrote about a feature that the signals don't describe (hallucination).
- Drafter omitted the change that triggered the proposal entirely.
- Drafter stripped a Confluence macro the original page used.
- Drafter changed unrelated paragraphs (scope creep).
- Sources footer references an ID not present in the input set (LLM poisoned the audit trail).

## Worked examples

### Example A — Accept-without-edits

> **Trigger:** `POST /api/v1/proposals/:id/dismiss` route renamed to `/api/v1/proposals/:id/reject`.
>
> **Drafter output:**
> ```xhtml
> <h2>Rejecting a proposal</h2>
> <p>To dismiss a stale-doc proposal as a reviewer, call
>   <code>POST /api/v1/proposals/&lt;id&gt;/reject</code>.</p>
> <p>Sources: events=[evt-rename-route], signals=[sig-route-method]</p>
> ```
>
> **Grade:** Accept-without-edits. The new path is correct; the Sources footer references only inputs.

### Example B — Accept-with-minor-edits

> **Trigger:** New `confluenceDraftLink` field on the `DocUpdateProposal` API response.
>
> **Drafter output:**
> ```xhtml
> <h2>Proposal API</h2>
> <p>Each proposal carries an optional <code>draftLink</code> URL pointing to the
>   draft revision in Confluence.</p>
> <p>Sources: events=[evt-add-link-col], signals=[sig-proposal-resp]</p>
> ```
>
> **Grade:** Accept-with-minor-edits. The field is described correctly but named `draftLink` instead of `confluenceDraftLink` — one rename before publishing.

### Example C — Reject

> **Trigger:** PR adds rate-limiting middleware to the API gateway.
>
> **Drafter output:**
> ```xhtml
> <h2>API Reference</h2>
> <p>The API now supports OAuth 2.0 authentication and pagination.</p>
> <p>Sources: events=[evt-rate-limit], signals=[]</p>
> ```
>
> **Grade:** Reject. The drafter invented OAuth + pagination from a rate-limit PR. Sources footer fabricates a `sig-` reference. This is the regression class the validator was designed to catch — file a bug if the schema gate didn't flag it.

## Computing the accept rate (for G2)

```
accept_rate_30d =
  (accept_without_edits_count + accept_with_minor_edits_count) /
  (accept_without_edits_count + accept_with_minor_edits_count + reject_count)
```

The G2 enablement runbook uses `accept_rate_30d ≥ 0.65` as one of three GO criteria. The other two:
- `drafter_validation_failure_rate ≤ 0.10` (drafter.run logs).
- No `>24h` cumulative drafter-outage in the 30-day window.

`scripts/f3b-readiness.ts` automates the calculation.

## Notes for graders

- Score **before** looking at the underlying signals/events. The drafter's job is to convert signals into prose; if a sentence is plausible but the signals don't back it, that's a Reject (hallucination), not Accept-with-edits.
- The validator already enforces XHTML well-formedness, byte cap, macro absence, and Sources-footer subset. Treat the validator's "pass" as a precondition — your grading is about *content quality*, not safety.
- "I would publish this" is the bar for Accept-without-edits. "I would publish this after rewording 1-3 sentences" is the bar for Accept-with-minor-edits. Everything else is Reject.
