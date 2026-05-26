# Drafter — small-wins bundle (addBulk + parallel writeback GETs + macro dedup)

**Status:** Backlog — P2 perf (housekeeping).
**Effort estimate:** 4h total (can fold into any other drafter PR opportunistically).
**Depends on:** nothing.

---

Three independent low-risk wins. Bundled because each is sub-day and they share no surface area beyond the drafter pipeline; PR'd together they make one focused review.

---

## B1 — Batch drafter enqueue from computeFreshness

### Finding

`packages/worker/src/jobs/computeFreshness.ts:619,670` enqueues drafter jobs one at a time inside the per-page processing loop:

```ts
await llmQueue.add(JOBS.GENERATE_DOC_UPDATE_DRAFT, {
  orgId,
  proposalId: createdProposalId,
} satisfies GenerateDocUpdateDraftPayload);
```

Each `add` is an independent Redis round-trip. The loop runs concurrently via `FRESHNESS_CONCURRENCY` (`:685-687`), but each add is still a separate LPUSH. For an org that drifted 30 pages, that's 30 sequential adds inside their async slots.

BullMQ exposes `Queue.addBulk()` which packs N enqueues into a single Redis LPUSH MULTI.

### Fix

Collect drafter payloads in a buffer scoped to the freshness run; flush via `addBulk` after the page loop completes:

```ts
const drafterPayloads: { name: string; data: GenerateDocUpdateDraftPayload }[] = [];

async function processPage(page) {
  // ... existing logic up through the proposal creation/escalation branch ...
  // INSTEAD of: await llmQueue.add(JOBS.GENERATE_DOC_UPDATE_DRAFT, {...});
  drafterPayloads.push({
    name: JOBS.GENERATE_DOC_UPDATE_DRAFT,
    data: { orgId, proposalId: createdProposalId } satisfies GenerateDocUpdateDraftPayload,
  });
}

// ... existing per-page Promise.all ...

if (drafterPayloads.length > 0) {
  try {
    await llmQueue.addBulk(drafterPayloads);
  } catch (err) {
    logger.warn({ err, orgId, count: drafterPayloads.length }, "Bulk drafter enqueue failed");
  }
}
```

Note: low-signal proposals already short-circuit BEFORE reaching the enqueue (`:596-616`) — they set `draftError: "low-signal"` directly and never call `add`. That branch is unchanged. Only the "would have called add" branches go into the buffer.

### Expected impact

10-20% reduction in enqueue wall-time across the batch. On a 30-page drift batch ≈ 15ms saved (negligible vs the freshness compute itself); the value is operational hygiene — one observable enqueue event instead of 30.

### Risk

Trivial. `addBulk` is a stable BullMQ API used in many other production deployments. Failure modes match `add`: the catch logs and proceeds (the freshness state itself is already written).

---

## B2 — Parallelize writeback's pre-PUT GETs

### Finding

`packages/worker/src/jobs/writeProposalDraftToConfluence.ts:550-624` (`attemptWrite`) runs three Confluence calls sequentially:

1. `:562` — `getCurrentPageVersion` (GET `/pages/{id}`)
2. `:582` — `getExistingDraftRevision` (GET `/pages/{id}?status=draft`)
3. `:600` — `updatePage` (PUT)

Calls 1 and 2 are read-only on the same pageId. Confluence allows concurrent GETs on the same resource. The pageStatus gate at `:569` rejects `archived`/`trashed` BEFORE the draft probe today — but probing a draft on an archived page is harmless (returns false; archived pages don't have drafts).

**Reuse, don't reinvent.** `packages/shared/src/integrations/confluence.client.ts:364-392` ALREADY ships `getPageMetadata` which does exactly this `Promise.all([getCurrentPageVersion, getExistingDraftRevision])`. The API's proposal-detail route (`proposals.ts:176-184`) already calls it. The writeback would be the third call site — extract once, reuse everywhere.

### Fix

`getPageMetadata` currently returns `{ pageStatus, version, lastEditedAt, hasExistingDraft }` but NOT `title`. The writeback needs `title` for the PUT body. Trivial 1-line extension — `getCurrentPageVersion` already returns `title`, just forward it:

```ts
// packages/shared/src/integrations/confluence.client.ts
export async function getPageMetadata(...): Promise<
  | { ok: true; pageStatus; version; title: string; lastEditedAt; hasExistingDraft }  // + title
  | { ok: false; status: number }
> {
  const [versionResult, draftProbe] = await Promise.all([...]);
  if (!versionResult.ok) return { ok: false, status: versionResult.status };
  return {
    ok: true,
    pageStatus: versionResult.pageStatus,
    version: versionResult.version,
    title: versionResult.title,       // NEW
    lastEditedAt: null,
    hasExistingDraft: draftProbe.exists,
  };
}
```

Then `attemptWrite` (`writeProposalDraftToConfluence.ts:550+`) replaces the two sequential calls with one:

```ts
const meta = await confluence.getPageMetadata(auth.cloudId, pageId, auth.token);
if (!meta.ok) return classifyStatus(meta.status, null);
if (meta.pageStatus !== "current") {
  return { kind: "target-state-blocked", confluenceStatus: meta.pageStatus };
}
if (meta.hasExistingDraft) {
  return { kind: "target-state-blocked", confluenceStatus: "draft" };
}
// PUT uses meta.title and meta.version — unchanged downstream.
```

The `ConfluenceWriter` interface (`writeProposalDraftToConfluence.ts:45-78`) drops its two getters in favor of `getPageMetadata`. Tests update their fakes accordingly.

### Expected impact

100-300ms saved per approve (typical Confluence Cloud round-trip is ~100-150ms). Visible to the user as a snappier "applying" → "applied" transition.

### Risk

Trivial. Both calls are idempotent reads. Worst case: the draft probe runs on a page about to be classified as archived/trashed — wasted round-trip, no side effect. Confirm `getExistingDraftRevision` handles 404 on archived pages gracefully (it does today — returns `{ exists: false }`).

---

## B3 — Single-pass macro detection in orchestrator

### Finding

`packages/worker/src/jobs/generateDocUpdateDraft.ts:311` calls `containsForbiddenTag(currentBody)` — a string-search check for `<ac:*>` / `<ri:*>` prefixes (`proposalDrafterUtils.ts:822-833`).

Then `:317`, when the body has macros and `allowMacroStrip` is false (L2 path), calls `extractMacros(currentBody)` — which walks the body via `fast-xml-parser` and returns a structured `ExtractedMacro[]` (`proposalDrafterUtils.ts:424`).

`extractMacros` already knows whether macros exist (its result's `macros.length`). The pre-check is redundant — it's a cheap-first guard, but it walks the same string. On a 100KB body that's a few-ms duplicated scan + a duplicate semantic question.

### Fix

Call `extractMacros` once; derive presence from the result:

```ts
const extracted = extractMacros(currentBody);
const currentBodyHasMacros = extracted.macros.length > 0;

let macrosForL2: ExtractedMacro[] = [];
let bodyForLLM = currentBody;
let usingL2Preservation = false;

if (currentBodyHasMacros && !loaded.allowMacroStrip) {
  macrosForL2 = extracted.macros;
  bodyForLLM = extracted.sanitized;
  usingL2Preservation = true;
  ctx.logger.info({ proposalId, macroCount: macrosForL2.length }, "drafter.run: applying L2 macro-preservation sentinels");
}
```

Note: when `allowMacroStrip=true` (L1 path), today the macros are passed through to Claude. With the change, we still pass `currentBody` (not `extracted.sanitized`) — L1's "rewrite + strip" semantics are unchanged. Only L2's sentinel work changes from "walk twice" to "walk once".

Verify `extractMacros` on a macro-free body returns `{ macros: [], sanitized: body }` cheaply (it does — early-return path at the start of the function).

### Expected impact

<5ms per drafter run on typical bodies. Value is code clarity — one body walk, one source of truth for `hasMacros`.

### Risk

Trivial. Behavior is byte-identical:
- macro-free body → `extracted.macros.length === 0`, sanitized === body, no L2 branch enters.
- L1 (`allowMacroStrip=true`) → unchanged (bodyForLLM = currentBody still).
- L2 (`allowMacroStrip=false`, macros present) → unchanged (extracted.sanitized = bodyForLLM).

`containsForbiddenTag` and `FORBIDDEN_TAG_PREFIXES` remain exported for other callers (`validateDraftBody` uses the same constants internally via `checkNoForbiddenMacros`).

---

## Verification (bundle)

- `pnpm test` in `packages/worker` — all existing tests must pass unchanged.
- New: in `computeFreshness.test.ts`, assert `llmQueue.addBulk` is called exactly once per freshness run that enqueues drafters; assert `llmQueue.add` is NOT called for drafter jobs in that path.
- New: in `writeProposalDraftToConfluence.test.ts`, assert both `getCurrentPageVersion` and `getExistingDraftRevision` are invoked before either resolves.
- New: in `generateDocUpdateDraft.test.ts`, assert `containsForbiddenTag` is invoked zero times during a drafter run; `extractMacros` invoked exactly once.
- `pnpm typecheck` clean.
- Manual sanity: trigger a single drafter run in dev; confirm `DrafterRunLog.elapsedMs` doesn't regress.

## Out of scope

- `stripTrailingSourcesFooters` is called three times across the lifecycle (`generateDocUpdateDraft.ts:286`, `:583`, `proposals.ts:238`). Each is on a different body version and bytewise <1ms — not worth memoizing.
- `addBulk` for other queues — review case-by-case; only `computeFreshness` enqueues in a tight loop today.
