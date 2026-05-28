// ADR-004 — central inventory of every feature toggle in AntAtlas.
//
// Source of truth. New toggles add an entry here; deleted toggles remove
// it. No magic strings elsewhere — call sites refer to entries by their
// TS key (e.g. `resolveToggle("CONFLUENCE_DRAFT_WRITEBACK", ...)`) and
// TypeScript enforces the spelling.
//
// Each entry declares: kind (release/operational/entitlement), value
// type, default, optional env-var override, whether per-org override is
// allowed, optional legacy-column for Phase 1 dual-read, the role
// required to flip, audit flag, optional sunset date, and a short
// human description for the Settings UI / audit trail.
//
// Migrated toggles (those with `legacyColumn`) keep writing through
// their existing PUT route during Phase 1. The new PUT
// /api/v1/feature-toggles/:key route refuses them with a 409 +
// legacyRoute pointer until Phase 2 backfills and drops the column.

import type { ToggleRegistryEntry } from "./types.js";

export const TOGGLES = {
  // ----- release (kill switch / staged rollout, sunset required) -----

  CONFLUENCE_DRAFT_WRITEBACK: {
    kind: "release",
    valueType: "boolean",
    defaultValue: false,
    envOverride: "ENABLE_CONFLUENCE_DRAFT_WRITEBACK",
    orgOverridable: false,
    requiresRole: "Owner",
    audit: true,
    sunset: { plannedRemoval: "2026-09-01", owner: "drafter" },
    description: "Enable worker write-back of approved Confluence drafts. F2 eval gate must clear first.",
  },

  // ----- operational (long-lived ops switch, sunset optional) -----

  LOCAL_POLLING_FALLBACK: {
    kind: "operational",
    valueType: "boolean",
    defaultValue: false,
    envOverride: "ENABLE_LOCAL_POLLING_FALLBACK",
    orgOverridable: false,
    requiresRole: "Owner",
    audit: true,
    description: "Worker re-enqueues INGEST_REPOS on an interval when GitHub webhooks can't reach localhost.",
  },

  DEPLOY_SKEW_WATCHDOG: {
    kind: "operational",
    valueType: "boolean",
    defaultValue: false,
    envOverride: "ENABLE_DEPLOY_SKEW_WATCHDOG",
    orgOverridable: false,
    requiresRole: "Owner",
    audit: true,
    description: "Worker exits when its gitSha diverges from the API for SKEW_TOLERANCE_SECONDS.",
  },

  RETENTION_DRY_RUN: {
    kind: "operational",
    valueType: "boolean",
    defaultValue: false,
    envOverride: "RETENTION_DRY_RUN",
    orgOverridable: false,
    requiresRole: "Owner",
    audit: true,
    description: "Nightly retention reaper counts but does not delete. Safety net for the first prod rollout.",
  },

  NO_LLM_MODE: {
    kind: "operational",
    valueType: "boolean",
    defaultValue: false,
    orgOverridable: true,
    legacyColumn: "noLLMMode",
    requiresRole: "Owner",
    audit: true,
    description: "Short-circuit all Claude/LLM call sites to deterministic-only paths.",
  },

  DOC_BODY_TO_LLM: {
    kind: "operational",
    valueType: "boolean",
    defaultValue: false,
    orgOverridable: true,
    legacyColumn: "docBodyToLLM",
    requiresRole: "Owner",
    audit: true,
    description: "Consent to transmit the full Confluence page body to Claude (drafter only).",
  },

  DRAFTER_DEBUG_LOG_RAW: {
    kind: "operational",
    valueType: "boolean",
    defaultValue: false,
    orgOverridable: true,
    legacyColumn: "drafterDebugLogRawOnFailure",
    requiresRole: "Owner",
    audit: true,
    description: "Drafter emits a 400-byte slice of Claude's raw response on validator-failure abstain.",
  },

  // ----- entitlement (per-org tier gate, no sunset) -----

  PILOT_MODE: {
    kind: "entitlement",
    valueType: "boolean",
    defaultValue: true,
    orgOverridable: true,
    legacyColumn: "pilotMode",
    requiresRole: "Owner",
    audit: true,
    description: "Org is on the design-partner tier (member cap applies, no billing).",
  },

  BILLING_OVERAGE_ENABLED: {
    kind: "entitlement",
    valueType: "boolean",
    defaultValue: false,
    orgOverridable: true,
    legacyColumn: "overageEnabled",
    requiresRole: "Owner",
    audit: true,
    description: "Allow LLM usage past the monthly token quota up to overageHardCapMultiplier x quota.",
  },
} as const satisfies Record<string, ToggleRegistryEntry>;

export type ToggleKey = keyof typeof TOGGLES;

// Conditional return type: the registry's `valueType` literal maps to
// the matching primitive. Because TOGGLES is `as const`, each entry's
// valueType is a string literal type, so this resolves at compile time.
export type ToggleValue<K extends ToggleKey> =
  (typeof TOGGLES)[K] extends { valueType: "boolean" } ? boolean :
  (typeof TOGGLES)[K] extends { valueType: "number" } ? number :
  (typeof TOGGLES)[K] extends { valueType: "string" } ? string :
  never;

export function isToggleKey(key: string): key is ToggleKey {
  return Object.prototype.hasOwnProperty.call(TOGGLES, key);
}

export function getToggleEntry<K extends ToggleKey>(key: K): (typeof TOGGLES)[K] {
  return TOGGLES[key];
}
