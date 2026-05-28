# ADR-004: Feature toggle registry + per-org overrides + dual-read resolver

**Status:** Accepted
**Date:** 2026-05-28
**Decision driver:** Toggle sprawl across `config.ts` env vars and `OrganizationSettings` boolean columns is unmanageable past ~15 flags. Introducing a registry now (~9 flags) prevents an early-stage schema rewrite later.

---

## Context

AntAtlas accumulated three coexisting toggle patterns in its first six months of pilot work:

1. **Env-driven booleans** parsed in `packages/api/src/config.ts` and `packages/worker/src/config.ts`:
   - `ENABLE_CONFLUENCE_DRAFT_WRITEBACK` (F2 staged rollout)
   - `ENABLE_LOCAL_POLLING_FALLBACK` (dev-only)
   - `ENABLE_DEPLOY_SKEW_WATCHDOG` (ops safety)
   - `RETENTION_DRY_RUN` (ops safety)
2. **Per-org boolean columns** on `OrganizationSettings` (`packages/shared/prisma/schema.prisma`):
   - `noLLMMode`, `docBodyToLLM`, `pilotMode`, `overageEnabled`, `drafterDebugLogRawOnFailure`
3. **Per-org numeric tunables** (also on `OrganizationSettings`) that are NOT toggles:
   - `drafterTokenBudgetPerHour`, `monthlyTokenQuota`, retention TTLs, category weights

Adding a new toggle today requires: Prisma migration → schema column → resolver edit (`resolveFreshnessConfig`) → route handler (`packages/api/src/routes/settings.ts`) → Settings UI → audit-action string. Acceptable at 5 flags. At 30 flags it produces schema sprawl, no deprecation lifecycle, no per-toggle audit query, and a "kitchen sink" feel on `OrganizationSettings`.

Several toggle-system shapes were considered (see Alternatives). This ADR records the choice.

---

## Decision

### Three-component in-house system

#### 1. Central registry (TypeScript, source of truth)

`packages/shared/src/featureToggles/registry.ts` is the inventory. Each toggle declares:

| Field | Purpose |
|---|---|
| `kind` | `release` (kill switch, sunset required) · `operational` (long-lived ops dial) · `entitlement` (per-org tier gate) · `experiment` (reserved, not implemented) |
| `valueType` | `boolean` · `number` · `string`. Resolver enforces on every source. |
| `defaultValue` | Returned when no override / column / env fires. |
| `envOverride` | Optional. The env var consulted before the registry default. |
| `orgOverridable` | When `false`, per-org override rows are ignored even if present. |
| `legacyColumn` | Phase 1 dual-read source on `OrganizationSettings`. Phase 2 drops this field and the column. |
| `requiresRole` | Role required to flip via the API. |
| `audit` | Whether the flip emits `feature_toggle.flipped`. |
| `sunset` | Required for `release` toggles. `{ plannedRemoval, owner }`. |
| `description` | One-line human description for Settings UI / audit trail. |

#### 2. One thin Prisma table

```prisma
model FeatureToggleOverride {
  id        String   @id @default(uuid())
  orgId     String
  key       String           // validated against TOGGLES registry on write
  value     Json             // boolean | string | number
  enabled   Boolean?         // mirror of `value` for boolean toggles (fast index)
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  createdByClerkUserId String?
  updatedByClerkUserId String?

  @@unique([orgId, key])
  @@index([key, enabled])    // "which orgs have toggle X enabled?"
  @@index([orgId])
  @@map("feature_toggle_overrides")
}
```

`value Json` supports multivariate without a future migration. `enabled Boolean?` is a fast-path mirror for the dominant boolean case so `WHERE key=? AND enabled=true` stays indexable; NULL for non-boolean toggles.

#### 3. Resolver — mirrors `resolveFreshnessConfig`

`packages/shared/src/featureToggles/resolve.ts` exposes `resolveToggle(key, ctx)` with precedence:

1. **orgOverride** — `FeatureToggleOverride` row, only when `entry.orgOverridable`
2. **legacyColumn** — Phase 1 dual-read from `OrganizationSettings`
3. **envOverride** — `process.env[entry.envOverride]`
4. **defaultValue** — from the registry entry

Every source is validated against `entry.valueType`. Type mismatch throws `ToggleResolutionError` so call sites surface 500 rather than silently returning a wrong value. `resolveAllToggles` is the bulk-read helper used by the Settings UI.

`packages/api/src/lib/featureToggles.ts` wraps the resolver with the Prisma fetch. It skips the DB calls the registry says are unneeded — `CONFLUENCE_DRAFT_WRITEBACK` (env-only, no orgOverridable, no legacyColumn) costs zero queries.

#### 4. Audit via existing `OrgAuditEvent`

Action: `feature_toggle.flipped`. Metadata: `{ key, previousValue, newValue, scope: "org" | "env" }`. Toggle key is now a first-class queryable axis — "when was CONFLUENCE_DRAFT_WRITEBACK ever flipped on, anywhere?" is one indexed query.

### Two-phase rollout

**Phase 1 (this PR)** — additive, no behavior change.
- Registry, table, resolver, helper, routes, parity tests land together.
- Migrated toggles still write through their existing routes (`PUT /api/v1/settings/llm-features`, `/freshness-config`). The new `PUT /api/v1/feature-toggles/:key` route refuses migrated keys with `409 USE_LEGACY_ROUTE` + `legacyColumn` pointer.
- Existing call sites (`packages/api/src/routes/proposals.ts`, `packages/api/src/routes/settings.ts`) read via `resolveToggleForOrg(...)` instead of `config.ENABLE_*`. Identical behavior because the env override is intact; parity is guarded by `packages/shared/src/__tests__/featureToggles.parity.test.ts`.

**Phase 2 (follow-up PR, ~1 quarter later)** — gated on Phase 1 stability.
- Backfill `FeatureToggleOverride` rows from each migrated column.
- Drop `legacyColumn` from the registry; drop columns from `OrganizationSettings` (one migration per toggle to keep blast radius small).
- Redirect writes from legacy routes to `/feature-toggles/:key`, or deprecate the legacy routes.

---

## Consequences

**Positive:**
- Adding a new toggle costs a registry entry + (optionally) a route call-site change. No migration per toggle.
- Single audit + UI surface; toggle key becomes a first-class queryable axis.
- Self-hostable: no vendor SDK, no outbound traffic to LaunchDarkly/GrowthBook/PostHog. Survives future Tier C restricted-network installs.
- Registry forces a `sunset` field on release toggles → deprecation lifecycle is mechanical, not memorial.
- Dual-read transition means zero customer-visible behavior change in Phase 1; rollback is reverting one commit.

**Negative:**
- Two systems coexist during Phase 1 (the new table + legacy columns). The resolver hides this from call sites, but ops mental model has to track both for ~1 quarter.
- The Json column requires explicit type assertions in the resolver. We accept the boilerplate for the multivariate flexibility — boolean-only would have been simpler but we have known incoming string/number toggles (drafter model selection, body caps as toggles).
- Skip-DB-when-registry-says-so optimisation in `resolveToggleForOrg` means the helper's perf characteristics depend on registry metadata, not call site. New entries that flip `orgOverridable` will silently add DB load to their call sites — documented in the registry comments.

**Neutral:**
- No percentage rollouts / cohort targeting. Pattern is documented but unbuilt; a `rolloutPercent` column can be added when the first feature needs it.
- No experiment toggles. AntAtlas has no A/B platform; the registry slot is reserved.

---

## Alternatives considered

### A. Vendor flag service (LaunchDarkly / GrowthBook / PostHog)

**Why considered:** Mature SDK, percentage rollouts, cohort targeting, audit log out of the box. Faster to ship.

**Why rejected:** Recurring cost; SDK requires outbound HTTPS to the vendor — kills future self-hosted enterprise installs (likely Tier C). Vendor lock-in for the toggle control plane is a long-term constraint we don't want on a load-bearing piece. At AntAtlas's flag count (~9), the in-house cost (~600 LOC including tests) is lower than the integration + ongoing cost.

### B. Keep adding boolean columns to `OrganizationSettings`

**Why considered:** Zero new infrastructure. Current pattern; familiar to the team.

**Why rejected:** Foot-cannon at ~30 columns. No inventory. No deprecation lifecycle. The schema review meeting goes 3 hours. Existing audit shape (`settings.llm_features.updated` with a `changedFields` array) is queryable per-settings-key, not per-toggle-key.

### C. JSON column on `Organization` ("settings blob")

**Why considered:** No new model; trivial to extend.

**Why rejected:** Loses indexability (`WHERE settings ->> 'noLLMMode' = true` doesn't use a regular index without a generated column). Loses type-safety at the DB level. Schema drift between code and stored data becomes invisible.

### D. Boolean-only `value` column (skip multivariate)

**Why considered:** Simpler resolver. Smaller surface.

**Why rejected:** Within 12 months we already expect multivariate toggles (drafter model selection — `LLM_DRAFTER_MODEL` could become a toggle; body caps; per-tier numeric thresholds). Switching `value Boolean` → `value Json` mid-flight is a migration we can avoid by paying ~30 LOC of type-validation now.

### E. Percentage rollout / cohort targeting from day 1

**Why considered:** "We'll need it eventually."

**Why rejected:** No customer pays for a percentage rollout today. Building cohort hashing + the UI + the audit story before the first staged-rollout feature is premature. Add it when the first feature needs it.

---

## Migration policy

| Current location | Registry key | Kind | Source during Phase 1 |
|---|---|---|---|
| `config.ENABLE_CONFLUENCE_DRAFT_WRITEBACK` | `CONFLUENCE_DRAFT_WRITEBACK` | release | env |
| `config.ENABLE_LOCAL_POLLING_FALLBACK` | `LOCAL_POLLING_FALLBACK` | operational | env |
| `config.ENABLE_DEPLOY_SKEW_WATCHDOG` | `DEPLOY_SKEW_WATCHDOG` | operational | env |
| `config.RETENTION_DRY_RUN` | `RETENTION_DRY_RUN` | operational | env |
| `OrganizationSettings.noLLMMode` | `NO_LLM_MODE` | operational | column |
| `OrganizationSettings.docBodyToLLM` | `DOC_BODY_TO_LLM` | operational | column |
| `OrganizationSettings.pilotMode` | `PILOT_MODE` | entitlement | column |
| `OrganizationSettings.overageEnabled` | `BILLING_OVERAGE_ENABLED` | entitlement | column |
| `OrganizationSettings.drafterDebugLogRawOnFailure` | `DRAFTER_DEBUG_LOG_RAW` | operational | column |

**Not migrated** (these are tunables, not toggles — they stay as columns):
- `drafterTokenBudgetPerHour`, `drafterMaxBodyBytes`, `monthlyTokenQuota`
- All `retain*Days` columns
- `categoryWeights`, `relevanceThreshold`, `driftingMaxDays`, `overageHardCapMultiplier`, `overageRatePer1MMicros`, `memberCap`

**Rule:** toggles for on/off-or-multivariate decisions; columns for numerics and structured config.
