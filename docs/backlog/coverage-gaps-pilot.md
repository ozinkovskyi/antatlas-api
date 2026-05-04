# Coverage Gaps — pilot-readiness backlog

Source: `/review-product` review of the Phase 2 (`spec` kind) proposal.
Verdict: shelve Phase 2 until a spec-anchored doc generator exists; the
work that actually moves a pilot forward is below.

## Principle

Every item on this branch must answer **"does this make a Staff/Principal
buyer more likely to sign a paid pilot?"** with a clear yes. Anything that
fails the test stays out of scope.

## Sequence (block-pilot items only)

| # | Title | Status | Effort | Pilot rationale |
|---|---|---|---|---|
| 1 | **`space` kind** (Phase 3 from the original roadmap) | TODO | M | Phase 1 plumbed `kind` but only one value ships today — the abstraction looks unused. Adding `space` validates the multi-kind story visually with a clean data shape (`ConfluenceSpace` is first-class) and a clean verb set (Open in Confluence, Dismiss). |
| 2 | **Coverage-gap dismissibility** | TODO | M | Without dismiss, gap rows accumulate forever and the page becomes a permanent yellow flag the reviewer learns to ignore. Pilot reviewers explicitly look for this — it's table stakes for any "things that need attention" surface. |
| 3 | **Rename "Undocumented" → "Coverage gaps"** | TODO | S | "Undocumented" is a category of one. With ≥2 kinds live the broader name fits the surface. Sets vocabulary so the customer reads the page the way the product means it. |

Items 1–3 ship together as one branch (`feat/coverage-gaps-pilot`) and
merge to `main` only when all three are green. Each PR-equivalent commit
is a stop-and-verify checkpoint.

## Explicitly OUT of scope on this branch

- `spec` kind (original Phase 2). Gates on a spec-anchored generator
  that doesn't exist. Adding the row without the generator ships a
  buyer-pause moment.
- Spec-anchored doc generator itself. Real product work, post-pilot.
- `service_node` kind. Schema cost, no validated customer demand.
- `Spec.repoId` denormalization. Useful but not pilot-blocking.
- Spec-drift proposals. Post-pilot.

## Files we'll touch (preview)

| Item | Backend (`antatlas-api`) | Frontend (`antatlas-app`) |
|---|---|---|
| 1 — space kind | `packages/api/src/routes/freshness.ts` (UNION add), tests in `packages/api/src/__tests__/routes/freshness.test.ts` | `src/hooks/useFreshness.ts` (extend `UndocumentedService`), `src/components/dashboard/UndocumentedTable.tsx` (kind badge column + space-row CTA), `src/pages/UndocumentedPage.tsx` if needed, tests |
| 2 — dismiss | new `CoverageGapDismissal` model in `packages/shared/prisma/schema.prisma`, new POST route in `freshness.ts`, exclusion filter in the listing query | Dismiss button on each row, optimistic invalidation via `["freshness", "undocumented"]`, tests |
| 3 — rename | (none) | `src/components/dashboard/AppSidebar.tsx` (nav label), `src/pages/UndocumentedPage.tsx` (header), route alias `/dashboard/undocumented` → `/dashboard/coverage-gaps`, tests |

## Acceptance — when this branch is mergeable

- A space with no inbound trusted match shows up as a gap row with kind=space; a space with one trusted match does not. Confirmed in DB + UI.
- Click "Dismiss" on a row → row disappears, refresh confirms persistence, the dismissed row does NOT re-surface on next ingest cycle.
- Sidebar nav reads "Coverage gaps"; the page header matches; old `/dashboard/undocumented` URL still resolves (back-compat alias).
- All existing tests still green; new tests cover the three additions.
- Manual smoke on a pilot-shaped fixture (≥1 repo gap + ≥1 space gap + ≥1 dismissed row) — the page reads coherently to a first-time viewer.

## Sequencing rule (small commits, one purpose each)

Each `git commit` on this branch addresses exactly one of:
- a schema migration
- a backend route change + its tests
- a frontend type change + its consumers
- a UI component change + its tests
- a docs/runbook change

No "fixed everything" commits. Reverting any single commit must leave
the branch in a buildable, testable state.

## Out-of-scope follow-ups (post-pilot, not on this branch)

These came up in the review and stay tracked but DO NOT land here:

- Spec-anchored doc generator — gates the original Phase 2 spec kind
- `Spec.repoId` schema migration — paired with the generator above
- `spec` kind in coverage gaps — gates on the generator
- `service_node` kind — schema work, low validated demand
- Spec-drift proposal surface — post-pilot
- Coverage-gap "what I missed" digest email — out of scope today
