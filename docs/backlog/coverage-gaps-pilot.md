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
| 1 | **`space` kind** (Phase 3 from the original roadmap) | DONE — api `296a5c8`, app `b7876da` | M | Phase 1 plumbed `kind` but only one value ships today — the abstraction looks unused. Adding `space` validates the multi-kind story visually with a clean data shape (`ConfluenceSpace` is first-class) and a clean verb set (Open in Confluence, Dismiss). |
| 2 | **Coverage-gap dismissibility** | DONE — shared `8d7e649`, api `e5b6b7b`, app `6465d9c` | M | Without dismiss, gap rows accumulate forever and the page becomes a permanent yellow flag the reviewer learns to ignore. Pilot reviewers explicitly look for this — it's table stakes for any "things that need attention" surface. |
| 3 | **Rename "Undocumented" → "Coverage gaps"** | DONE — app `ff55a24` (back-compat redirect lives at `App.tsx:107`) | S | "Undocumented" is a category of one. With ≥2 kinds live the broader name fits the surface. Sets vocabulary so the customer reads the page the way the product means it. |

Items 1–3 shipped together on `feat/coverage-gaps-pilot`. Merge to
`main` only after the manual smoke check below passes.

## Scope additions during sprint (item 1 follow-ups)

The original item 1 plan ("just add a space row with a kind badge")
turned out to be insufficient mid-sprint — first pilot-shaped fixture
revealed cognitive collisions between Coverage gaps and the Review
queue. These were added under the same branch, all anchored to item 1:

| Add | What | Commit |
|---|---|---|
| 1.a | **Flavor sub-typing** on space rows: `structural` (no anchor at all) vs `triage_backlog` (engine attempted, reviewer hasn't ratified) | api `9998690` + app `b96bfe1` |
| 1.b | **Review-queue cross-link** — triage_backlog rows deeplink to `/dashboard/review?status=unmapped&spaceId=:id`; the queue shows a contextual banner with a Clear-filter escape hatch | api `9998690` + app `b96bfe1` |
| 1.c | **`pendingMatchCount` counts matches, not pages** — earlier query returned per-page counts, off-by-N when one page held multiple unmapped matches; the badge now matches the deeplinked queue's row count exactly | api `a2e2beb` |
| 1.d | **Pending-vs-covered rule fix** — earlier rule hid any space with ≥1 trusted match, even if 4 other pages held unmapped work; fix surfaces a space whenever pending > 0 regardless of trusted | api `929dca6` |
| 1.e | **`spaceId` preservation across tab switches** — `handleStatusChange` previously dropped the space scope when a reviewer switched Open→Trusted; symmetry with q-preservation, banner-driven UX | app `168cde5` |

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

- A space with ≥1 pending (unmapped/needs_review) match surfaces as a gap row with kind=space, flavor=triage_backlog, and a Review-queue deeplink badge. A space with zero pending matches and ≥1 trusted match is hidden (fully covered, nothing left to triage). A space with no matches at all surfaces as kind=space, flavor=structural, with an Open-in-Confluence verb. Confirmed in DB + UI. (Note: an earlier acceptance criterion in this doc said "a space with one trusted match does not surface" — that rule was wrong; commit `929dca6` flipped it to the rule above.)
- Click "Dismiss" on a row → row disappears, refresh confirms persistence, the dismissed row does NOT re-surface on next ingest cycle.
- Sidebar nav reads "Coverage gaps"; the page header matches; old `/dashboard/undocumented` URL still resolves (back-compat alias at `App.tsx:107`).
- All existing tests still green; new tests cover items 1–3 plus the 1.a–1.e follow-ups (api 230, app 396 at sprint close).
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
