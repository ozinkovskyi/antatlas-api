# F1/F2 LLM Input Audit (F3 / A3)

**Date:** 2026-05-13
**Auditor:** F3 sprint A3 task
**Purpose:** Before the F3 drafter ships, enumerate every existing `callClaude` /
`callClaudeExtended` call site and document its inputs against the canonical
trust-gate matrix (memory: `project_impact_feature_system_design.md` §2). Verify
the schema-level CI guard is active. Surface any precedents that change the F3
design.

---

## TL;DR

Four Claude call sites exist in the worker after B1:

| Site | LLM inputs | Body content sent? | Consent gate |
|---|---|---|---|
| `linkDocsToCode.ts:164` | doc title + first 3000 chars of doc body + repo names/dirs | **YES** (truncated to 3000 chars) | `cfg.noLLMMode === false` |
| `generateDocs.ts:255` | service name + GitHub README (5000 chars) + manifest files + section prompt | **YES** (truncated, multiple files) | `cfg.noLLMMode === false` |
| `freshnessSummary.ts:204` (via `computeFreshness.ts:338`) | doc title + commit headlines (≤200 char) + spec change before/after JSON (≤2KB) + match metadata | **NO** | `cfg.noLLMMode === false` |
| `generateDocUpdateDraft.ts:~268` (F3 B1) | doc title + full current page body (≤100KB) + match metadata + evidence headlines + spec change before/after JSON | **YES** (up to 100KB, full body) | `noLLMMode=false` **AND** `docBodyToLLM=true` |

**Finding:** body-to-LLM transmission already exists in two pre-F3 surfaces
(`linkDocsToCode` and `generateDocs`), both gated on `noLLMMode` only. The F3
system design memo's claim that `docBodyToLLM` introduces "a new outbound data
class" is **partially incorrect** — the data class is not new; only the F3
drafter's volume (100KB cap vs 3-5KB truncated snippets) is meaningfully larger.

**Action:** keep the `docBodyToLLM` flag for F3 (rationale below), update the
system design memo to clarify this is "stricter consent on a larger surface"
rather than "first-time consent." Do NOT retroactively re-gate `linkDocsToCode`
or `generateDocs` — that's a behaviour regression on existing customer flows.

The schema CI gate (`packages/shared/src/__tests__/schemaForbiddenColumns.test.ts`)
is active and passing as of A1, with `draftBody`, `draftBodyHash`, and
`docBodyToLLM` allow-listed with reviewer notes.

---

## Method

```sh
grep -rn "callClaude\|callClaudeExtended" packages/worker/src \
  --include="*.ts" | grep -v test | grep -v "claude.client.ts"
```

For each non-test call site, read the surrounding code and document:
1. **What flows in:** every field passed into the `user` message.
2. **Body class:** does any input carry raw customer content (doc body,
   source code, raw spec) or is it metadata only (titles, headlines,
   normalized JSON fragments ≤2KB)?
3. **Consent gate:** what flag does the caller check before invoking Claude?
4. **Retention:** what's persisted from the round-trip?

---

## Site 1 — `linkDocsToCode.ts:164`

Purpose: when deterministic signals don't anchor a doc to ≥2 distinct repos,
ask Claude which repo(s) the doc documents.

**File:** `packages/worker/src/jobs/linkDocsToCode.ts`
**Prompt:** `LINKING_SYSTEM_PROMPT` (`claude.client.ts:35-52`)
**Trigger:** `distinctRepoCount < 2 && !cfg.noLLMMode` (line 150)

**Inputs to Claude (user message at lines 156-163):**
```
PAGE TITLE: <doc title>
PAGE CONTENT (first 3000 chars):
<content.substring(0, 3000)>

REPOSITORIES AND THEIR TOP-LEVEL STRUCTURE:
- <repo name>: <hardcoded top-level-dirs list>
```

Where `content` is fetched ephemerally via `withEphemeralFetch(getPageContent(...))`
at lines 128-132. So the page body **IS** transmitted to Claude, truncated to
the first 3000 chars.

**Data class:** raw customer doc content (truncated). Maps to ZONE-A category
defined in memo §2.

**Gate:** `cfg.noLLMMode === false`. No separate body-to-LLM consent.

**Retention:** Claude's response is parsed as JSON `{ links: [...] }`, the
inferred links become `llmSignals[]`, persisted as `MatchSignal` rows of
type `llm_semantic_support` with a weight cap of 0.5 (per the trust gate —
LLM signals cannot auto-link a match). Raw response text is logged at
WARN level when parsing fails; **the input page-body text is never persisted.**

**Assessment:** existing precedent for body-to-LLM, predates F3. The 3000-char
cap and the LLM-signal weight cap (0.5) limit blast radius. **Keep as-is.**

---

## Site 2 — `generateDocs.ts:255`

Purpose: AI-generate a new Confluence page for a service node that has no
documentation. Drafts per-section content (overview, architecture, API surface,
…) and writes them as a draft page in Confluence.

**File:** `packages/worker/src/jobs/generateDocs.ts`
**Prompts:** `DOC_GENERATION_SYSTEM_PROMPT` + per-section `DOC_SECTION_PROMPTS`
(`claude.client.ts:106-147`).
**Trigger:** `cfg.noLLMMode === false` (line 106). Job is opt-in via a UI
button on the Coverage Gaps page.

**Inputs to Claude (per-section user message at lines 247-253):**
```
## Service: <node.name>

## Source Material
<sourceMaterial>

## Task
<section prompt>
```

`sourceMaterial` is assembled by `gatherSourceMaterial` (line 401):
- Service name, repo full name, language, base path (metadata only)
- File tree (paths only, no content — DB metadata)
- **README content (5000 chars via `slice(0, 5000)`)** — ephemeral fetch (line 452-465)
- **Manifest files** (e.g. `package.json`, `go.mod`, `pyproject.toml`) — ephemeral fetch

**Data class:** raw customer source content (README + manifests, truncated).
Per-repo, on-demand. Maps to ZONE-A.

**Gate:** `cfg.noLLMMode === false`. No separate body-to-LLM consent.

**Retention:** generated XHTML written to a Confluence draft page via
`createPage(..., status: "draft")` (line 229). Original Claude response text
is NOT persisted to AntAtlas DB; only progress + the resulting page id is
recorded on `DocGeneration` rows.

**Assessment:** existing precedent for body-to-LLM, predates F3. User-triggered
(button click), per-doc, with explicit "draft" labelling in the generated
content (line 271 banner). **Keep as-is.**

---

## Site 3 — `freshnessSummary.ts:198` (called from `computeFreshness.ts:338`)

Purpose: produce the `changeSummary` text that appears on stale docs in the
dashboard's detail panel. Shipped in S2.2 (F2).

**File:** `packages/worker/src/jobs/freshnessSummary.ts`
**Prompt:** `SUMMARY_SYSTEM_PROMPT` (`claude.client.ts:54-69`).
**Trigger:** `score === "stale"` AND `cfg.noLLMMode === false` (computeFreshness.ts:295)

**Inputs to Claude (via `buildSummaryPrompt` at lines 53-91):**
```
DOCUMENTATION PAGE: "<docTitle>"
FRESHNESS STATE: <stale|drifting|...>
MATCH: status=<...>, confidence=<0-100>/100

COMMITS SINCE DOC WAS LAST UPDATED:
- id=<eventId> | <YYYY-MM-DD> by <author>: <commitHeadline ≤200 chars>
- ... (up to MAX_EVENT_HEADLINES = 10)

BREAKING SPEC SIGNALS (top 3):
- id=<signalId> | <changeType> at <pointer>
    before: <JSON fragment ≤2KB>
    after:  <JSON fragment ≤2KB>

End your response with a Sources line referencing ONLY the IDs above:
  Sources: events=[<event-ids>], signals=[<signal-ids>]
```

**Data class:** doc title (metadata), commit headlines (≤200 chars each — per
the `truncateCommitHeadline` writer), spec change normalized JSON fragments
(≤2KB each — per `SpecChangeSignal` writer cap), match metadata. **No body
content.** Aligned with what the trust-gate matrix permits.

**Gate:** `cfg.noLLMMode === false`. Correct.

**Retention:** validated output (Sources footer must subset provided IDs)
persisted to `FreshnessScore.changeSummary` (text only, no ID leak).

**Assessment:** **clean.** No body-to-LLM. `noLLMMode` is the right and only
gate. F3 does not need to revisit this site.

---

## CI gate verification

**File:** `packages/shared/src/__tests__/schemaForbiddenColumns.test.ts`

- **Active:** runs as part of `pnpm --filter @antatlas/shared test`.
- **Passing as of A1** (with three new allow-list entries: `draftBody`,
  `draftBodyHash`, `docBodyToLLM`).
- **Catches:** any new column whose name matches
  `/(content|body|raw|diff|patch|snippet)/i` without an explicit allow-list
  entry.
- **Stale-allow-list guard:** also asserts that every allow-list entry refers
  to a column that currently exists in the schema — so removing a column
  without removing its entry is also caught.

---

## Update to the system-design memo

The memo at `memory/project_impact_feature_system_design.md` §2 frames
`docBodyToLLM` as introducing "a new outbound data class." That's imprecise
given the existing precedents. The accurate framing:

| Surface | Body class | Volume | Consent gate today |
|---|---|---|---|
| `linkDocsToCode` (F1) | doc body | 3000-char truncated snippet | `noLLMMode` |
| `generateDocs` (P3) | GitHub source (README + manifests) | per-file truncated to 5KB | `noLLMMode` |
| **F3 drafter (NEW)** | doc body | **up to 100KB** | **`docBodyToLLM`** + `noLLMMode` |

`docBodyToLLM` is therefore better described as "**stricter consent on a
larger-surface body-to-LLM transmission**" — not as "first-time consent." The
gate exists because the volume and the value proposition (AI rewrites your
doc, not AI helps us match it) materially differ from the existing surfaces.

This memo will be updated as part of A3's completion (separate edit, same PR).

---

## Findings summary

- **Pre-existing body-to-LLM precedents:** 2 (`linkDocsToCode`, `generateDocs`).
  Both gated on `noLLMMode`. Truncated snippets, not full bodies. Per-repo or
  user-triggered. Keep as-is.
- **F3 drafter justification for `docBodyToLLM` stands:** volume (100KB vs 3-5KB)
  + scope (full body vs truncated) + value-prop distinction make the stricter
  gate the right call.
- **F2 (`freshnessSummary`) is clean:** metadata-only inputs; covered by
  `noLLMMode`.
- **CI gate is enforcing the column-name pattern:** any future column matching
  the forbidden regex requires reviewer-justified allow-list entry.

## No new tasks generated

The audit confirms F3's design is sound; no follow-up tasks required.
