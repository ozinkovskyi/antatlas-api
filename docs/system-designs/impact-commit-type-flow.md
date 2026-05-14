# Impact column — commit-type classification flow

**Scope:** how a commit's "kind" (feat / fix / refactor / etc.) is derived, persisted, and surfaced in the dashboard's Impact column.

**As of:** 2026-05-13 (post the M1 sort + Impact-2 pill rendering)

---

## TL;DR

The system classifies the same commit **twice** — once on the server (stored on `RepoChangeEvent.commitKind`) and again on the client (regex re-parsed at render time). The server's classification is **persisted but not exposed in the freshness API response** — the frontend re-parses from `commitMessage`. The two parsers use different regexes with subtly different acceptance rules, and the client's `CommitType` union doesn't fully match the server's `CommitKind` vocabulary. This is a single classification problem currently solved with two diverging implementations.

---

## Data-flow diagram

```
┌─────────────────────────────────────────────────────────────────────┐
│ INGEST                                                              │
└─────────────────────────────────────────────────────────────────────┘

  GitHub webhook (push or pr_merge)
       │
       ▼
  packages/api/src/routes/github.ts:441
       │
       │   for each commit:
       │     commit.commitKind = parseCommitKind(commit.message)
       │     // KIND_RE = /^(feat|fix|refactor|chore|docs|style|test|
       │     //            build|ci|perf|revert)(?:\([^)]*\))?(!)?:/i
       │     // Returns one of 11 kinds OR null.
       ▼
  BullMQ enqueue: github-ingestion / processPushEvent
       │
       ▼
  packages/worker/src/jobs/processPushEvent.ts:80
       │
       │   prisma.repoChangeEvent.create({
       │     commitMessage,         // full message (capped headline)
       │     commitHeadline,        // first line, ≤200 chars
       │     commitKind: <parsed>,  // SERVER VOCABULARY (CommitKind, 11)
       │     ...
       │   })
       ▼
  Postgres: RepoChangeEvent row persisted

  (Backfill path: packages/worker/src/jobs/backfillRepoChangeEvents.ts:186
   also calls parseCommitKind; same vocabulary, same storage.)

┌─────────────────────────────────────────────────────────────────────┐
│ DOWNSTREAM USE — SERVER                                             │
└─────────────────────────────────────────────────────────────────────┘

  packages/worker/src/jobs/computeFreshness.ts:154
       │
       │   SELECT commitKind FROM repo_change_events ...
       │
       ▼
  packages/worker/src/jobs/computeFreshness.ts:176
       │
       │   kindMult = commitKindMultiplier(e.commitKind)
       │   // 1.0 for feat/fix/perf/revert/other
       │   // 0.5 for refactor/chore/style/build/ci/docs/test
       │
       ▼
  Freshness scoring (downweights chore/refactor signals)

┌─────────────────────────────────────────────────────────────────────┐
│ FRESHNESS API → CLIENT                                              │
└─────────────────────────────────────────────────────────────────────┘

  GET /api/v1/freshness/pages
       │
       │   SELECTs commitHeadline + commitMessage from RepoChangeEvent
       │   *** DOES NOT select commitKind ***   ← key finding
       │
       ▼
  Response payload (per page):
       commits: [{
         sha, message, author, date, filesChanged, url
                ↑
                full message text — kind is re-parsed downstream
       }]

┌─────────────────────────────────────────────────────────────────────┐
│ CLIENT — RE-PARSING                                                 │
└─────────────────────────────────────────────────────────────────────┘

  antatlas-app/src/hooks/useFreshness.ts
       │
       │   useQuery → FreshnessItem[] with commits[].message
       │
       ▼
  Three independent re-parse call sites:

  ┌─────────────────────────────┐
  │ 1. Impact column            │  src/components/dashboard/FreshnessTable.tsx:475
  │    summarizeImpact(commits) │      → src/lib/freshness.ts:50
  │                             │            → parseCommitType(message)
  │                             │              regex: /^(\w+)(?:\(.+?\))?!?:\s/
  │                             │              checks against KNOWN_TYPES set
  │                             │              returns CommitType (9 variants
  │                             │                   incl. "other")
  │                             │      → commitTypePillClasses(type)
  │                             │      → render pills
  └─────────────────────────────┘

  ┌─────────────────────────────┐
  │ 2. Priority column          │  src/lib/freshness.ts:145
  │    computePriority(item)    │      → parseCommitType(message)
  │                             │      → CHANGE_TYPE_WEIGHT lookup
  │                             │      → staleDays × sum(weights) → level
  └─────────────────────────────┘

  ┌─────────────────────────────┐
  │ 3. DetailPanel commit list  │  src/components/dashboard/DetailPanel.tsx:87
  │    groupCommitsByType()     │      → parseCommitType(message)
  │                             │      → group commits by type
  │                             │      → render with CHANGE_GROUP_CONFIG
  │                             │        ("New features" / "Bug fixes" / ...)
  └─────────────────────────────┘
```

## Vocabulary comparison

| | Server `CommitKind` | Client `CommitType` | Client `KNOWN_TYPES` set |
|---|---|---|---|
| `feat` | ✓ | ✓ | ✓ |
| `fix` | ✓ | ✓ | ✓ |
| `refactor` | ✓ | ✓ | ✓ |
| `perf` | ✓ | ✓ | ✓ |
| `docs` | ✓ | ✓ | ✓ |
| `chore` | ✓ | ✓ | ✓ |
| `ci` | ✓ | ✓ | ✓ |
| `test` | ✓ | ✓ | ✓ |
| `build` | ✓ | ✗ (not in union) | ✓ (in set!) |
| `style` | ✓ | ✗ (not in union) | ✓ (in set!) |
| `revert` | ✓ | ✗ | ✗ |
| `other` (synthesized for unparseable) | ✗ (null) | ✓ | ✗ |

**Mismatch:** the client's KNOWN_TYPES set includes `build` and `style`, but the `CommitType` union does not. Today `parseCommitType` does `return raw as CommitType` after a KNOWN_TYPES check — a type-cast lie that's silently rescued by the `default:` branches in `commitTypePillClasses` and `commitTypeColor`. A `build:` commit ends up rendered as a quiet pill, but a future caller that switches on `CommitType` without a default would crash.

## Regex differences

| | Server `KIND_RE` | Client `COMMIT_TYPE_PATTERN` |
|---|---|---|
| Pattern | `/^(feat\|fix\|...)(?:\([^)]*\))?(!)?:/i` | `/^(\w+)(?:\(.+?\))?!?:\s/` |
| Trailing whitespace required | No | Yes (`\s`) |
| Vocabulary enforced in regex | Yes (anchored alternation) | No (`\w+`), then checked against `KNOWN_TYPES` |
| Case-insensitive | Yes (`/i`) | No (manual `.toLowerCase()` after match) |

**Concrete divergence:** the message `"fix:no-space-after-colon"` is classified `fix` by the server, but `other` by the client (the client requires `:\s`).

## Why this exists today

P2.8 added `RepoChangeEvent.commitKind` for the **freshness-scoring multiplier** (chore/refactor downweighted to 0.5x). The intent was server-side only — the multiplier feeds the freshness algorithm, not the UI.

Impact-2 (the dashboard column work) added client-side pills WITHOUT consulting `commitKind`. The frontend invented its own classifier because the freshness API response didn't expose the server's parsed value.

This is **convergent but uncoordinated evolution** — two teams (or the same team in two PRs) implementing the same parsing for different consumers.

## Risks / consequences

1. **Vocabulary drift.** Adding a kind on the server (e.g., `build` → 0.5x multiplier) does not automatically give the frontend a corresponding pill. Future kinds will land asymmetrically.
2. **Regex drift.** A commit message `"fix:urgent"` shows `fix` weight on the server but `other` pill on the client. Reviewer confusion.
3. **Wasted work.** ~1500 regex executions per dashboard render (100 rows × ~5 commits avg × 3 call sites). Cheap individually, redundant in aggregate.
4. **Type-cast lie.** `KNOWN_TYPES` includes `build`/`style`; `CommitType` union doesn't. Silent today because of `default:` branches in the helpers; surfaces the moment anyone adds an exhaustive switch.

## Proposed simplification (P1 candidate)

Expose `commitKind` in the freshness API response:

```
packages/api/src/routes/freshness.ts:360 — add `commitKind` to the
RepoChangeEvent select + the response shape for `commits[]`.

antatlas-app/src/data/types.ts — extend CommitDetail with
  `commitKind?: CommitKind | null` (and add CommitKind to the type
   surface via @antatlas/shared exports).

antatlas-app/src/lib/freshness.ts:21 — parseCommitType becomes a
  pure fallback for when commitKind is null. Primary read path:
  use the server-parsed value.

Frontend KNOWN_TYPES + CommitType union — align with server
CommitKind (drop the `build`/`style` cast inconsistency, add `revert`,
add explicit pill-class cases as needed).
```

After this: one classifier, one regex, one vocabulary. The client falls back to its regex only for legacy data without `commitKind`.

---

## File index

| Role | Path |
|---|---|
| Server parser (canonical) | `packages/shared/src/utils/commitKind.ts` |
| Server-side type | `packages/shared/src/types/jobs.ts:62` (CommitKind) |
| Webhook-time classification | `packages/api/src/routes/github.ts:441` |
| Push-event persistence | `packages/worker/src/jobs/processPushEvent.ts:80` |
| Backfill classification | `packages/worker/src/jobs/backfillRepoChangeEvents.ts:186` |
| Freshness-multiplier consumer | `packages/worker/src/jobs/computeFreshness.ts:154,176` |
| API response shape | `packages/api/src/routes/freshness.ts:289-360` |
| Client parser (duplicate) | `antatlas-app/src/lib/freshness.ts:21-27` |
| Client type union | `antatlas-app/src/lib/freshness.ts:5-14` |
| Impact pill colors | `antatlas-app/src/lib/freshness.ts:94` |
| Impact column cell | `antatlas-app/src/components/dashboard/FreshnessTable.tsx:475` |
| Priority column | `antatlas-app/src/lib/freshness.ts:109` |
| DetailPanel commit grouping | `antatlas-app/src/components/dashboard/DetailPanel.tsx:84` |
