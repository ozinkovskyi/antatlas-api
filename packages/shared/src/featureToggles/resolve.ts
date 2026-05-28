// ADR-004 — feature-toggle resolver.
//
// Precedence (highest wins):
//   1. orgOverride  — FeatureToggleOverride row, only when entry.orgOverridable
//   2. legacyColumn — Phase 1 dual-read from OrganizationSettings
//   3. envOverride  — process.env[entry.envOverride]
//   4. defaultValue — from the registry entry
//
// Validation: the resolver enforces the registry's `valueType` on every
// source. Mismatches throw — better to crash a request than serve a
// nonsense value. Routes catch and return 500 with a stable error code.
//
// Env parsing follows the existing convention from packages/api/src/config.ts:
//   - unset or empty  → no env override (fall through)
//   - "true"/"false"  → boolean
//   - integer string  → number
//   - any string      → string

import { TOGGLES, type ToggleKey, type ToggleValue } from "./registry.js";
import type {
  FeatureToggleOverrideRow,
  LegacySettingsLike,
  ToggleScalarValue,
  ToggleValueType,
} from "./types.js";

export class ToggleResolutionError extends Error {
  constructor(
    public readonly key: string,
    public readonly source: "orgOverride" | "legacyColumn" | "env" | "default",
    public readonly reason: string,
  ) {
    super(`toggle ${key}: ${source} ${reason}`);
    this.name = "ToggleResolutionError";
  }
}

export interface ResolveToggleCtx {
  orgOverride?: FeatureToggleOverrideRow | null;
  legacySettings?: LegacySettingsLike;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export function resolveToggle<K extends ToggleKey>(
  key: K,
  ctx: ResolveToggleCtx = {},
): ToggleValue<K> {
  const entry = TOGGLES[key];
  if (!entry) {
    // Unreachable in well-typed code; defensive for runtime callers.
    throw new ToggleResolutionError(key, "default", "unknown toggle key");
  }

  // 1. orgOverride (only when entry permits per-org overrides)
  if (entry.orgOverridable && ctx.orgOverride && ctx.orgOverride.key === key) {
    const v = ctx.orgOverride.value;
    if (v !== null && v !== undefined) {
      return assertValueType(key, "orgOverride", v, entry.valueType) as ToggleValue<K>;
    }
  }

  // 2. legacyColumn (Phase 1 dual-read for migrated toggles)
  const legacyColumn = "legacyColumn" in entry ? (entry as { legacyColumn?: string }).legacyColumn : undefined;
  if (legacyColumn && ctx.legacySettings) {
    const v = (ctx.legacySettings as Record<string, unknown>)[legacyColumn];
    if (v !== null && v !== undefined) {
      return assertValueType(key, "legacyColumn", v, entry.valueType) as ToggleValue<K>;
    }
  }

  // 3. envOverride
  const envName = "envOverride" in entry ? (entry as { envOverride?: string }).envOverride : undefined;
  if (envName) {
    const raw = (ctx.env ?? process.env)[envName];
    const parsed = parseEnv(raw, entry.valueType);
    if (parsed !== undefined) {
      return parsed as ToggleValue<K>;
    }
  }

  // 4. defaultValue
  return entry.defaultValue as ToggleValue<K>;
}

// Bulk read: builds the full keyed record for the Settings UI / API GET.
// Pass all of the org's override rows; the helper filters per-key.
export interface ResolveAllToggleCtx {
  overrides?: FeatureToggleOverrideRow[];
  legacySettings?: LegacySettingsLike;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface ResolvedToggle {
  key: ToggleKey;
  value: ToggleScalarValue;
  source: "orgOverride" | "legacyColumn" | "env" | "default";
}

export function resolveAllToggles(ctx: ResolveAllToggleCtx = {}): ResolvedToggle[] {
  const overridesByKey = new Map<string, FeatureToggleOverrideRow>();
  for (const o of ctx.overrides ?? []) {
    overridesByKey.set(o.key, o);
  }
  const result: ResolvedToggle[] = [];
  for (const key of Object.keys(TOGGLES) as ToggleKey[]) {
    const trace = traceResolution(key, {
      orgOverride: overridesByKey.get(key) ?? null,
      legacySettings: ctx.legacySettings,
      env: ctx.env,
    });
    result.push({ key, value: trace.value, source: trace.source });
  }
  return result;
}

// Internal — mirrors resolveToggle but also returns which tier produced
// the value. Used by resolveAllToggles + tests.
export function traceResolution<K extends ToggleKey>(
  key: K,
  ctx: ResolveToggleCtx,
): { value: ToggleValue<K>; source: "orgOverride" | "legacyColumn" | "env" | "default" } {
  const entry = TOGGLES[key];

  if (entry.orgOverridable && ctx.orgOverride && ctx.orgOverride.key === key) {
    const v = ctx.orgOverride.value;
    if (v !== null && v !== undefined) {
      return {
        value: assertValueType(key, "orgOverride", v, entry.valueType) as ToggleValue<K>,
        source: "orgOverride",
      };
    }
  }
  const legacyColumn = "legacyColumn" in entry ? (entry as { legacyColumn?: string }).legacyColumn : undefined;
  if (legacyColumn && ctx.legacySettings) {
    const v = (ctx.legacySettings as Record<string, unknown>)[legacyColumn];
    if (v !== null && v !== undefined) {
      return {
        value: assertValueType(key, "legacyColumn", v, entry.valueType) as ToggleValue<K>,
        source: "legacyColumn",
      };
    }
  }
  const envName = "envOverride" in entry ? (entry as { envOverride?: string }).envOverride : undefined;
  if (envName) {
    const raw = (ctx.env ?? process.env)[envName];
    const parsed = parseEnv(raw, entry.valueType);
    if (parsed !== undefined) {
      return { value: parsed as ToggleValue<K>, source: "env" };
    }
  }
  return { value: entry.defaultValue as ToggleValue<K>, source: "default" };
}

function assertValueType(
  key: string,
  source: "orgOverride" | "legacyColumn",
  raw: unknown,
  expected: ToggleValueType,
): ToggleScalarValue {
  if (expected === "boolean" && typeof raw === "boolean") return raw;
  if (expected === "number" && typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (expected === "string" && typeof raw === "string") return raw;
  throw new ToggleResolutionError(
    key,
    source,
    `expected ${expected}, got ${typeof raw}`,
  );
}

function parseEnv(raw: string | undefined, expected: ToggleValueType): ToggleScalarValue | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (expected === "boolean") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    return undefined;  // unrecognised — fall through to default.
  }
  if (expected === "number") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
  return raw;
}

// Public — coerce `value` to the boolean mirror written to the
// FeatureToggleOverride.enabled column. NULL for non-boolean toggles.
export function deriveEnabledMirror(value: ToggleScalarValue, valueType: ToggleValueType): boolean | null {
  return valueType === "boolean" ? Boolean(value) : null;
}
