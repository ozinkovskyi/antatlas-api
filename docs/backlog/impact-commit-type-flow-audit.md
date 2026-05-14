# Impact column — commit-type classification audit

**Status:** Backlog — audit findings, not yet picked up for implementation.
**Discovered:** 2026-05-13 via `/review-feature` on the IMPACT flow.
**Cross-reference:** `antatlas-api/docs/system-designs/impact-commit-type-flow.md` for the full data-flow diagram + vocabulary / regex comparison tables.
**Effort estimate:** P1 ≈ 1 day total; P2 ≈ 2-3 days; P3 deferred.

---

## The headline finding

The same commit gets classified **twice** — once by the server (`parseCommitKind` at webhook ingest, persisted on `RepoChangeEvent.commitKind`), and once by the client (`parseCommitType` at render time, three independent call sites). The server's result is **persisted but not exposed in the freshness API response**, so the client re-parses from `commitMessage`. The two parsers use different regexes with subtly different acceptance rules; the client's `CommitType` union doesn't fully match the server's `CommitKind` vocabulary.

This is convergent but uncoordinated evolution: P2.8 added `commitKind` for the freshness multiplier (server-only consumer); Impact-2 added client pills without consulting it.

**Concrete consequences:**
- The message `"fix:urgent"` (no space after colon) is `fix` on the server, `other` on the client. Reviewer sees a muted "other" pill while the freshness algorithm correctly downweighted-or-not as a fix.
- The client's `KNOWN_TYPES` set includes `"build"` and `"style"`, but the `CommitType` union does not. The cast `return raw as CommitType` silently lies — currently rescued only by `default:` branches in the pill helpers.
- Adding a kind on the server (a future migration) does NOT auto-update the frontend. Future kinds will land asymmetrically.

Overall product review score: **14/25** (Discoverability 3, Error recovery 2, Feedback loops 4, Performance 3, Edge-case coverage 2).

---

## P1 — High impact, low effort (≈1 day total)

### P1.1 — Expose `commitKind` from the freshness API; use it on the client

The architectural fix. The server already has the answer; the client doesn't see it.

**Backend:**
- `packages/api/src/routes/freshness.ts:273,360` — add `commitKind: true` to the `repoChangeEvent` select; include it in the `commits[]` shape of the response.

**Frontend:**
- `antatlas-app/src/data/types.ts` — extend `CommitDetail` with `commitKind?: CommitKind | null`.
- Re-export `CommitKind` from `@antatlas/shared` to the frontend (or duplicate the type in `data/types.ts` to avoid the cross-package dep — the codebase currently does NOT depend on shared from the frontend).
- `antatlas-app/src/lib/freshness.ts:21` — `parseCommitType` becomes a fallback. Primary read path: trust the server-provided `commitKind` when present.

**Tests:** the existing 13 + 9 Impact tests should still pass (mock data lacks `commitKind`, so the fallback path is exercised). Add one test asserting that when `commitKind` IS present, the regex is NOT called.

**Trust verify:** `commitKind` is metadata about the message, not new content. Already persisted and audited via the existing webhook trust path. No new outbound data class.

### P1.2 — Fix the `build` / `style` type-cast lie

`antatlas-app/src/lib/freshness.ts:21-27`. `KNOWN_TYPES` includes `build` and `style`; `CommitType` union does not. `return raw as CommitType` lies — silently rescued by `default:` branches. Remove `build` and `style` from `KNOWN_TYPES` so they fall through to `"other"` (matches existing pill behavior, simplest fix).

**Tests:** add 2 cases in `freshness.lib.test.ts` — `"build: bundler update"` parses to `"other"`, `"style: formatting"` parses to `"other"`.

### P1.3 — Tooltip + aria-label per pill

`antatlas-app/src/components/dashboard/FreshnessTable.tsx:485-489`. The pill says `feat` but means `New feature` to a non-engineer. Lift `CHANGE_TYPE_LABEL` from `DetailPanel.tsx:38-75` (`CHANGE_GROUP_CONFIG`) into `src/lib/freshness.ts` as a shared export. Reuse on both surfaces. Add `title={CHANGE_TYPE_LABEL[type]}` and `aria-label` to each pill.

**Tests:** assert `title="New feature"` on the feat pill, etc.

### P1.4 — Tooltip on the `+N` overflow indicator

`antatlas-app/src/components/dashboard/FreshnessTable.tsx:491-492`. Today `+2` reads as "two more of something." Change to `title={impact.types.slice(2).map(t => t.type).join(", ")}` so hover reveals `"+2: docs, chore"`.

**Tests:** add one to the existing `+N overflow` test asserting `title` attribute is set correctly.

### P1.5 — Server↔client agreement regression test

Co-locate in `antatlas-app/src/test/freshness.lib.test.ts` (the client side is what diverged). Fixture: 20 real-world commit messages (conventional, non-conventional, `:no-space`, multi-line, body containing `feat:`). Assert the client's `parseCommitType` agrees with the server's `parseCommitKind` for the conventional cases — and explicitly document the cases where they DON'T (so future drift surfaces).

If P1.1 ships first, this becomes "the client's regex is only invoked when commitKind is null — and even then, here are the cases we accept may drift" which is a strictly better contract.

---

## P2 — High impact, higher effort (≈2-3 days)

### P2.1 — Mixpanel telemetry on `other` rate per org

If >50% of an org's commits classify as `other`, the Impact column degenerates into a uniform muted blob and the feature loses value. Wire from `useFreshness.ts` after data arrives: emit `{ orgId, totalCommits, otherCount, otherPct }` once per dashboard load. Mixpanel pipeline already exists per CLAUDE.md. Use to decide which pilot orgs need P2.2.

### P2.2 — Heuristic fallback for non-conventional commits

Extend `parseCommitKind` (server, canonical) AND `parseCommitType` (client, fallback) to infer kind from `filesChanged` when the message has no conventional prefix:
- Only `*.md` touched → `docs`
- Only `*.test.*` / `__tests__/*` → `test`
- Only `package.json` / `pnpm-lock.yaml` / `Dockerfile` → `chore`
- Only `.github/workflows/*` → `ci`

Rescues ~30% of `other` commits with high confidence. Server-side version goes in `packages/shared/src/utils/commitKind.ts` so worker + API + (eventually) the frontend can all use it.

### P2.3 — Surface `commitKindMultiplier` downweighting in the UI

When ALL commits in a row are 0.5x-multiplied (e.g., only chore + docs), add a small "(low impact)" badge next to the file count. The backend already does this math at `computeFreshness.ts:176` — the dashboard just doesn't tell the user. Prevents reviewer alarm fatigue on rows the algorithm itself considers low-priority.

---

## P3 — Parking lot

- Per-org overrides for the type → multiplier table (currently hardcoded at `commitKind.ts:39-50`).
- Render the breaking-change marker (`!` in conventional commits) as a separate visual treatment. Currently the `!` is parsed by both regexes and discarded.
- Inline edit on the pill: right-click → reclassify → trains a per-org override.
- Localization of `CHANGE_TYPE_LABEL` (currently English-only).
- Replace both regex parsers with a parsed-AST library (e.g., `conventional-commits-parser`). Adds a dep; not worth it until/unless P1.1 + P2.2 prove insufficient.

---

## Re-open trigger

Re-open this entire backlog item if either:

1. **P1.1 doesn't ship within 30 days** — the regex-divergence bug (P1's headline) keeps accumulating reviewer confusion incidents.
2. **P2.1 telemetry reveals an org with >50% `other` rate** — that org's dashboard is degraded TODAY and waiting for P2.2 is no longer optional.

Otherwise: P1 ships as one small sprint; P2 + P3 stay deferred.

---

## Out of scope (explicit)

- Server-side regex rewrite to require trailing whitespace (would match the client's stricter rule but BREAKS commits that ingested correctly under the looser rule — silent data loss). The right direction is the OTHER way: client converges on the server's rules via P1.1.
- Adding a `revert` kind to the client (the server has it; the client's union doesn't). Map `revert` → `other` on the client until product feedback proves we need a distinct pill.
- Auto-classification training (ML). Massive scope for a column-decoration feature. Reconsider only if P2.2's deterministic rules cover <70% of `other` commits and product feedback says the column is still un-readable.
