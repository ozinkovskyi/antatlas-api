// ADR-004 — shared types for the feature-toggle registry + resolver.
//
// Intentionally Prisma-free so this module is safe to import from any
// package (api, worker, future frontend bundle). FeatureToggleOverrideRow
// is a minimal subset of the Prisma model — callers pass the bits the
// resolver needs without us pulling @prisma/client into the type surface.

import type { OrgMemberRole } from "../orgMemberRole.js";

export type ToggleKind = "release" | "operational" | "entitlement" | "experiment";

export type ToggleValueType = "boolean" | "number" | "string";

export type ToggleScalarValue = boolean | number | string;

// Subset of OrganizationSettings the resolver may read for migrated
// toggles. Kept open-ended because each migrated toggle declares its
// own `legacyColumn` field name; the resolver indexes into this bag
// dynamically. Callers pass the whole OrganizationSettings row.
export type LegacySettingsLike = Record<string, unknown> | null | undefined;

// Subset of the Prisma FeatureToggleOverride model the resolver reads.
// Keeping this loose so callers don't have to import @prisma/client into
// shared code paths.
export interface FeatureToggleOverrideRow {
  key: string;
  value: unknown;  // Json column — registry's valueType is enforced on resolve.
  enabled?: boolean | null;
}

export interface ToggleSunset {
  plannedRemoval: string;  // ISO date, e.g. "2026-09-01"
  owner: string;
}

export interface ToggleRegistryEntry {
  kind: ToggleKind;
  valueType: ToggleValueType;
  defaultValue: ToggleScalarValue;
  // When set, the env var with this name overrides the default before
  // org-row / legacy-column reads short-circuit. Used for ops kill
  // switches (e.g. ENABLE_CONFLUENCE_DRAFT_WRITEBACK).
  envOverride?: string;
  // When false, per-org override rows are ignored even if present. Used
  // for global kill switches that must not be flipped per-tenant.
  orgOverridable: boolean;
  // Phase 1 dual-read source — the OrganizationSettings column this
  // toggle is migrating from. Resolver falls back to this column when
  // no override row exists. Phase 2 drops both this field and the
  // column itself.
  legacyColumn?: string;
  // Role required to flip this toggle via the API. The route enforces;
  // the registry just declares.
  requiresRole: OrgMemberRole;
  audit: boolean;
  sunset?: ToggleSunset;
  description: string;
}
