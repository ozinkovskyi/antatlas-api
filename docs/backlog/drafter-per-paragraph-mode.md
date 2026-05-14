# Drafter — Per-paragraph mode (L3)

**Status:** Backlog — deferred pending L2 prod data
**Original sprint slot:** Post-F3 sprint, Stage L, item L3
**Effort estimate:** 5 days (rough)
**Depends on:** L2 (macro-preservation via sentinel replacement) shipping + 30 days of prod telemetry

---

## Why this exists

L1 (per-doc `allowMacroStrip` opt-in) and L2 (sentinel-replacement macro preservation) together should cover the vast majority of real Confluence pages. L3 is the **third release valve** — it only earns engineering effort if L2's sentinel approach can't carry macro-heavy pages, e.g. when macros split across paragraphs in ways that confuse Claude's preservation contract.

We intentionally **do not commit** to L3 until prod data says we have to. The L2 contract is "drafter abstains over vandalism" — that contract holds even when L2 reaches its limits, so the floor stays trustworthy without L3.

---

## Re-open trigger (read in order; both are floors, not ceilings)

Re-open this item and start scoping if, **30 days post-L2 ship**, either:

1. **Abstain rate floor breach** — >25% of stale-doc proposals on macro-bearing pages still abstain with `draftError='macro-sentinel-mismatch'`. Means Claude is dropping/duping/fabricating sentinels often enough that whole-page rewrite isn't tractable.
2. **Reviewer accept-rate floor breach** — accept-rate on macro-bearing drafts (proposals where `currentBodyHasMacros && !draftStrippedMacros`) is <50% within 30 days. Means whole-page rewrite produces drafts reviewers reject often enough that the cost/benefit tilts toward per-paragraph.

Either trigger fires → re-open. Both clean → leave deferred. Re-evaluate at 60 days if borderline.

**Measurement queries** (sketches — fill in at re-open time):

```sql
-- (1) macro-sentinel-mismatch abstain rate, last 30d
SELECT
  COUNT(*) FILTER (WHERE "draftError" = 'macro-sentinel-mismatch')::float
    / NULLIF(COUNT(*) FILTER (WHERE "draftedAt" IS NOT NULL), 0)
FROM "DocUpdateProposal"
WHERE "draftedAt" > now() - INTERVAL '30 days';

-- (2) reviewer accept-rate on macro-bearing drafts, last 30d
-- (requires a join against the proposal's currentBody at draft time —
--  use a `draftHadMacros` column on the proposal if we haven't already)
```

If we don't yet have `draftHadMacros` on `DocUpdateProposal` at L3 re-open time, that's the first piece of work (one schema column, ~0.5d).

---

## Design sketch (intentionally light)

The sketch is here so re-open isn't a cold start. Treat it as a starting point, not a spec.

### Pipeline shape

Today (L2):
```
currentBody → extractMacros() → sanitized → Claude(rewrite whole doc) → reinjectMacros() → draftBody
```

L3 candidate:
```
currentBody
  → splitByBlock()                    // tokenize on </p>, </h2>, </h3>, </li>, </tr>, etc.
  → for each block:
       extractMacros(block)
       → Claude(rewrite this block in context of N neighbors)
       → reinjectMacros()
       → validateBlock()
  → reassemble()
  → validateNoStructuralDrift()       // block count + heading hierarchy must match input
  → draftBody
```

### Why block-level helps

- **Macro density per block is lower** than per page — fewer sentinels for Claude to juggle per call → lower mismatch rate.
- **Block-level abstain is recoverable** — one bad block doesn't kill the whole proposal; we surface a partial draft with skipped-block markers.
- **Block-level accept/reject in the UI** unlocks per-paragraph reviewer trust ("I'll take the second bullet, reject the third").

### Why it's expensive (the reason we defer)

- **N× Claude calls per draft** — even a 10-block page is a 10× token spend vs the whole-doc call.
- **`ProposalDiffView` becomes per-block** — current diff view assumes one big BEFORE/AFTER pair. Per-block needs a per-block accept/reject control, per-block sentinel state, partial-apply path on Approve.
- **Per-block consistency contract** — Claude needs context about siblings to keep terminology consistent across blocks. Either we send a `priorBlocks` summary or we let drift happen. Both have failure modes.
- **Validator gets harder** — `validateDraftBody` today checks the whole doc as a single XHTML tree. Per-block needs both per-block validation AND a post-reassembly tree-walk, because a block can be valid in isolation but break the parent structure when stitched back in.

### Files that would change (rough)

Backend:
- `packages/worker/src/jobs/proposalDrafterUtils.ts` — add `splitByBlock`, `reassembleBlocks`, `validateNoStructuralDrift`
- `packages/worker/src/jobs/generateDocUpdateDraft.ts` — replace single-call flow with per-block loop; new abstain reasons `block-structural-drift`, `partial-draft-too-thin`
- `packages/worker/src/integrations/claude.client.ts` — new `PROPOSAL_BLOCK_DRAFT_SYSTEM_PROMPT` with sibling-context contract
- `packages/shared/prisma/schema.prisma` — `DocUpdateProposal.draftBlocks Json?` (per-block draft state for partial-apply path); `draftHadMacros Boolean @default(false)` (if not already added by then)
- Per-org token budget (B3) — needs revisit, since per-block multiplies token spend

Frontend:
- `antatlas-app/src/components/dashboard/ProposalDiffView.tsx` — per-block accept/reject UI; partial-apply summary
- `antatlas-app/src/hooks/useProposals.ts` — `useApproveProposalBlocks(blockIds[])` variant of approve
- `antatlas-app/src/lib/storageFormatDiff.ts` — tokenize aligned with backend `splitByBlock`

Confluence write-back (F1):
- `writeProposalDraftToConfluence` — handle partial-apply by stitching accepted blocks into current body before write; reject path no longer rewrites the whole page

### Tests that must exist before ship

- Block tokenizer round-trip: `reassemble(splitByBlock(x)) === x` byte-for-byte for ≥10 representative XHTML fixtures (matches L2's macro round-trip).
- Block-level abstain: a single bad block produces a partial draft, not a whole-doc abstain.
- Structural drift detector: a Claude response that drops/duplicates a heading is rejected.
- Token spend ceiling: rolling 1h budget honored across the per-block call fan-out (the budget check must run BEFORE the first block call, not per-block).
- Partial-apply round-trip: accept blocks {1,3,5} on a 6-block proposal → resulting Confluence draft matches the expected stitched body.

---

## Open questions (resolve at re-open, not now)

- **Block size lower bound?** Single-sentence `<p>` blocks are too small for Claude to do useful work. Either coalesce small blocks pre-call or cap at "blocks with ≥N tokens". Pick one based on prod block-size histogram.
- **Sibling-context contract?** Send full neighboring blocks as context, or just block headings? Full context = expensive; headings-only = drift risk. Probably headings + the block being rewritten, but verify with eval fixtures.
- **Block IDs stable across re-runs?** If a proposal supersedes and re-drafts, block IDs must align so reviewers don't lose accept/reject state. Probably hash `(blockIndex, blockType, contentHash)` — but verify the contentHash doesn't kill stability when the block being rewritten is the changed one.
- **What does partial-apply mean for the abstain contract?** If only 2/6 blocks draft successfully, is that a `partial` status or do we still call it `open` with partial blocks? Probably new status value `partial-draft` — separate from `applying` / `superseded`.

---

## Out of scope even if re-opened

- Multi-model routing per block (Sonnet for small, Opus for large). Premature optimization until L3 baseline ships.
- LLM-mediated block reordering. Strictly an in-place rewrite product.
- User-editable block boundaries in the UI. Reviewers accept/reject existing blocks; they don't redraw them.
- Real-time draft streaming. Batch-only at L3 v1.

---

## 2026-05-14 evidence-based deferral — early-trigger check via observer script

User couldn't wait the natural 30-day re-open window. Built
`packages/api/scripts/l2-abstain-summary.ts` to compress the wait into
a SQL aggregate. Pre-committed thresholds (matching the two re-open
triggers above):

| Trigger | Threshold | Action if met |
|---|---|---|
| `macro-sentinel-mismatch / total-macro-bearing` | ≥ 25% | SHIP L3 |
| `applied / (applied + dismissed)` on macro-bearing | < 50% | SHIP L3 |
| both below threshold | — | CLOSE-DEFERRED |
| macro-bearing N < 10 | — | INSUFFICIENT-DATA → defer provisionally |

**Run on 2026-05-14:**
```
Total drafted proposals in window:     1
Macro-bearing proposals:               0
  L1 stripped:                         0
  L2 abstained (macro):                0
  L2 sentinel mismatch:                0

Verdict: INSUFFICIENT-DATA → CLOSE-DEFERRED-PROVISIONALLY
```

**Interpretation:** at current dev-scale usage, L2 hasn't been
exercised against macro-bearing pages enough to produce a signal. The
observer script is checked in as a reusable artifact — re-run any
time, and if either trigger crosses its threshold the verdict line
flips to `SHIP-L3` mechanically. No subjective re-evaluation needed.

**This closes #82 with evidence**, not with an arbitrary 30-day
calendar wait. The natural re-open path is now: re-run the observer
periodically (or after any macro-heavy customer ingest) and react to
the verdict.

### Caveat to address if/when L3 ships

Macro-bearing detection is currently a 3-way OR proxy
(`draftStrippedMacros=true OR draftError IN ('macro-bearing',
'macro-sentinel-mismatch')`). The proper signal would be a persisted
`draftHadMacros Boolean @default(false)` column on
`DocUpdateProposal`, written by `generateDocUpdateDraft.ts` after the
`extractMacros` call. ~0.5d schema work; do it at L3 re-open.
