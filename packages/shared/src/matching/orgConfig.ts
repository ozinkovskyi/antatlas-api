import {
  CATEGORY_WEIGHTS,
  FRESHNESS,
  RELEVANCE_THRESHOLD,
} from "../constants.js";

// P2.4 / P2.5 / P2.6 / P2.10 — per-org freshness configuration.
//
// The freshness algorithm reads three constants today: category weights,
// the relevance threshold, and the drifting-vs-stale day cutoff. Any of
// them may be overridden per-org via OrganizationSettings. This module
// exposes a single resolver — callers ask for a fully-resolved config
// for an orgId and don't worry about which fields fell through to
// defaults.
//
// Trust note: org-specific overrides cannot weaken the trust model
// (they don't bypass the LLM-no-auto-link rule, can't read raw content,
// don't disable the audit trail). They only tune the freshness signal.

export interface FreshnessConfig {
  categoryWeights: Record<string, number>;
  relevanceThreshold: number;
  driftingMaxDays: number;
  noLLMMode: boolean;
  // P2.7 — retention TTLs in days. `null` for retainMatchDecisionLogDays
  // means "indefinite" (compliance default); positive integers cap the
  // age in days.
  retainRepoChangeEventDays: number;
  retainTrailEventDays: number;
  retainSourceFetchAuditDays: number;
  retainMatchDecisionLogDays: number | null;
  // B7 — OrgAuditEvent retention TTL in days. `null` resolves to the
  // default 365 in the reaper; positive integers override; `0` is the
  // "keep forever" sentinel (same convention as matchDecisionLog).
  retainOrgAuditEventDays: number | null;
}

export const DEFAULT_FRESHNESS_CONFIG: FreshnessConfig = {
  categoryWeights: { ...CATEGORY_WEIGHTS },
  relevanceThreshold: RELEVANCE_THRESHOLD,
  driftingMaxDays: FRESHNESS.DRIFTING_MAX_DAYS,
  noLLMMode: false,
  retainRepoChangeEventDays: 365,
  retainTrailEventDays: 365,
  retainSourceFetchAuditDays: 90,
  retainMatchDecisionLogDays: null,    // indefinite by default
  retainOrgAuditEventDays: 365,        // 1 year of activity by default
};

// Shape of the OrganizationSettings row a caller passes in. Keep this
// loose so the shared package doesn't have to import Prisma types.
export interface OrgSettingsLike {
  categoryWeights?: unknown;
  relevanceThreshold?: number | null;
  driftingMaxDays?: number | null;
  noLLMMode?: boolean | null;
  retainRepoChangeEventDays?: number | null;
  retainTrailEventDays?: number | null;
  retainSourceFetchAuditDays?: number | null;
  retainMatchDecisionLogDays?: number | null;
  retainOrgAuditEventDays?: number | null;
}

/** Merge a settings row with defaults. NULL/undefined fields fall through. */
export function resolveFreshnessConfig(settings: OrgSettingsLike | null | undefined): FreshnessConfig {
  if (!settings) return { ...DEFAULT_FRESHNESS_CONFIG };
  return {
    categoryWeights: mergeCategoryWeights(settings.categoryWeights),
    relevanceThreshold:
      typeof settings.relevanceThreshold === "number" && Number.isFinite(settings.relevanceThreshold)
        ? clamp(settings.relevanceThreshold, 0, 1)
        : DEFAULT_FRESHNESS_CONFIG.relevanceThreshold,
    driftingMaxDays:
      typeof settings.driftingMaxDays === "number" && Number.isInteger(settings.driftingMaxDays) && settings.driftingMaxDays > 0
        ? settings.driftingMaxDays
        : DEFAULT_FRESHNESS_CONFIG.driftingMaxDays,
    noLLMMode: settings.noLLMMode === true,
    retainRepoChangeEventDays: positiveIntOrDefault(
      settings.retainRepoChangeEventDays,
      DEFAULT_FRESHNESS_CONFIG.retainRepoChangeEventDays,
    ),
    retainTrailEventDays: positiveIntOrDefault(
      settings.retainTrailEventDays,
      DEFAULT_FRESHNESS_CONFIG.retainTrailEventDays,
    ),
    retainSourceFetchAuditDays: positiveIntOrDefault(
      settings.retainSourceFetchAuditDays,
      DEFAULT_FRESHNESS_CONFIG.retainSourceFetchAuditDays,
    ),
    // MatchDecisionLog default is "indefinite" (null). Only positive ints
    // override it; everything else (null, undefined, 0, negative) keeps null.
    retainMatchDecisionLogDays:
      typeof settings.retainMatchDecisionLogDays === "number" &&
      Number.isInteger(settings.retainMatchDecisionLogDays) &&
      settings.retainMatchDecisionLogDays > 0
        ? settings.retainMatchDecisionLogDays
        : DEFAULT_FRESHNESS_CONFIG.retainMatchDecisionLogDays,
    // B7 — OrgAuditEvent retention. `0` keeps the value (means "forever"
    // sentinel honored by the reaper), positive ints override the default,
    // null/undefined falls through to the 365d default.
    retainOrgAuditEventDays:
      typeof settings.retainOrgAuditEventDays === "number" &&
      Number.isInteger(settings.retainOrgAuditEventDays) &&
      settings.retainOrgAuditEventDays >= 0
        ? settings.retainOrgAuditEventDays
        : DEFAULT_FRESHNESS_CONFIG.retainOrgAuditEventDays,
  };
}

function positiveIntOrDefault(v: unknown, def: number): number {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : def;
}

function mergeCategoryWeights(override: unknown): Record<string, number> {
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    return { ...DEFAULT_FRESHNESS_CONFIG.categoryWeights };
  }
  const merged: Record<string, number> = { ...DEFAULT_FRESHNESS_CONFIG.categoryWeights };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    // Only accept the known category keys with finite numeric weights in [0, 1].
    if (typeof v === "number" && Number.isFinite(v) && Object.prototype.hasOwnProperty.call(merged, k)) {
      merged[k] = clamp(v, 0, 1);
    }
  }
  return merged;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}
