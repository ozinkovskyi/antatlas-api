// ADR-004 — per-org toggle helper used by call sites.
//
// One concentrated place where the resolver, the FeatureToggleOverride
// table, and the OrganizationSettings dual-read source are stitched
// together. When Phase 2 drops `legacyColumn` reads, only this file
// needs to change — call sites keep calling resolveToggleForOrg.

import type { PrismaClient } from "@prisma/client";
import {
  resolveToggle,
  resolveAllToggles,
  TOGGLES,
  type ResolvedToggle,
  type ToggleKey,
  type ToggleValue,
} from "@antatlas/shared";

export async function resolveToggleForOrg<K extends ToggleKey>(
  prisma: PrismaClient,
  orgId: string,
  key: K,
): Promise<ToggleValue<K>> {
  const entry = TOGGLES[key];
  // Skip the DB calls the registry says we don't need. CONFLUENCE_DRAFT_WRITEBACK
  // is env-only (orgOverridable=false, no legacyColumn) — fetching the override
  // row or the settings row would just be wasted I/O on the hot approve path.
  const override = entry.orgOverridable
    ? await prisma.featureToggleOverride.findUnique({
        where: { orgId_key: { orgId, key } },
      })
    : null;
  const hasLegacyColumn = "legacyColumn" in entry && Boolean((entry as { legacyColumn?: string }).legacyColumn);
  const settings = hasLegacyColumn
    ? await prisma.organizationSettings.findUnique({ where: { orgId } })
    : null;
  return resolveToggle(key, {
    orgOverride: override,
    legacySettings: settings,
    env: process.env,
  });
}

export async function resolveAllTogglesForOrg(
  prisma: PrismaClient,
  orgId: string,
): Promise<ResolvedToggle[]> {
  const [overrides, settings] = await Promise.all([
    prisma.featureToggleOverride.findMany({ where: { orgId } }),
    prisma.organizationSettings.findUnique({ where: { orgId } }),
  ]);
  return resolveAllToggles({
    overrides,
    legacySettings: settings,
    env: process.env,
  });
}
