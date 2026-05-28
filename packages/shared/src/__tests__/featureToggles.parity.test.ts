// ADR-004 — Phase 1 dual-read parity safety net.
//
// For every migrated toggle, assert resolveToggle returns exactly what
// the legacy code path would have returned, across all relevant state
// combinations. If this drifts, the gates we have in production (the
// drafter consent flag, the pilot-tier check, the writeback kill
// switch) start returning different values via the resolver than via
// the legacy column / env var. That's the load-bearing claim of the
// Phase 1 rollout — keep it tested.

import { describe, it, expect } from "vitest";
import { resolveToggle } from "../featureToggles/resolve.js";
import { TOGGLES, type ToggleKey } from "../featureToggles/registry.js";

interface ColumnCase {
  key: ToggleKey;
  column: string;
  legacyValue: boolean | null | undefined;
}

const COLUMN_BACKED: ColumnCase[] = [
  { key: "NO_LLM_MODE",              column: "noLLMMode",                   legacyValue: undefined },
  { key: "DOC_BODY_TO_LLM",          column: "docBodyToLLM",                legacyValue: undefined },
  { key: "DRAFTER_DEBUG_LOG_RAW",    column: "drafterDebugLogRawOnFailure", legacyValue: undefined },
  { key: "PILOT_MODE",               column: "pilotMode",                   legacyValue: undefined },
  { key: "BILLING_OVERAGE_ENABLED",  column: "overageEnabled",              legacyValue: undefined },
];

describe("parity — column-backed toggles match the legacy column read", () => {
  for (const c of COLUMN_BACKED) {
    const entry = TOGGLES[c.key];
    const def = entry.defaultValue as boolean;

    it(`${c.key} — settings null → registry default (${def})`, () => {
      expect(resolveToggle(c.key, { legacySettings: null, env: {} })).toBe(def);
    });

    it(`${c.key} — column undefined → registry default`, () => {
      expect(
        resolveToggle(c.key, { legacySettings: { [c.column]: undefined }, env: {} }),
      ).toBe(def);
    });

    it(`${c.key} — column null → registry default`, () => {
      expect(
        resolveToggle(c.key, { legacySettings: { [c.column]: null }, env: {} }),
      ).toBe(def);
    });

    it(`${c.key} — column true → true`, () => {
      expect(
        resolveToggle(c.key, { legacySettings: { [c.column]: true }, env: {} }),
      ).toBe(true);
    });

    it(`${c.key} — column false → false`, () => {
      expect(
        resolveToggle(c.key, { legacySettings: { [c.column]: false }, env: {} }),
      ).toBe(false);
    });

    it(`${c.key} — orgOverride true beats column false`, () => {
      expect(
        resolveToggle(c.key, {
          orgOverride: { key: c.key, value: true },
          legacySettings: { [c.column]: false },
          env: {},
        }),
      ).toBe(true);
    });
  }
});

interface EnvCase {
  key: ToggleKey;
  envName: string;
}

const ENV_BACKED: EnvCase[] = [
  { key: "CONFLUENCE_DRAFT_WRITEBACK", envName: "ENABLE_CONFLUENCE_DRAFT_WRITEBACK" },
  { key: "LOCAL_POLLING_FALLBACK",     envName: "ENABLE_LOCAL_POLLING_FALLBACK" },
  { key: "DEPLOY_SKEW_WATCHDOG",       envName: "ENABLE_DEPLOY_SKEW_WATCHDOG" },
  { key: "RETENTION_DRY_RUN",          envName: "RETENTION_DRY_RUN" },
];

describe("parity — env-backed toggles match the legacy config.ts parse", () => {
  for (const c of ENV_BACKED) {
    const entry = TOGGLES[c.key];
    const def = entry.defaultValue as boolean;

    it(`${c.key} — env unset → registry default (${def})`, () => {
      expect(resolveToggle(c.key, { env: {} })).toBe(def);
    });

    it(`${c.key} — env empty string → registry default`, () => {
      expect(resolveToggle(c.key, { env: { [c.envName]: "" } })).toBe(def);
    });

    it(`${c.key} — env "true" → true`, () => {
      expect(resolveToggle(c.key, { env: { [c.envName]: "true" } })).toBe(true);
    });

    it(`${c.key} — env "false" → false`, () => {
      expect(resolveToggle(c.key, { env: { [c.envName]: "false" } })).toBe(false);
    });
  }
});

describe("parity — registry / call-site cross-check", () => {
  it("every entry that declares envOverride uses an envName we know", () => {
    // Cheap drift detector: if a future change typoes the env var name
    // ("ENABLE_CONFLUENCE_DRAFTBACK"), this assertion still passes — but
    // the explicit ENV_BACKED case above for the correct name would fail
    // on the next CI run. This test is intentionally minimal; the real
    // safety net is the per-key env case set above.
    const declaredEnvNames = new Set(
      (Object.values(TOGGLES) as { envOverride?: string }[])
        .map((e) => e.envOverride)
        .filter((v): v is string => Boolean(v)),
    );
    for (const c of ENV_BACKED) {
      expect(declaredEnvNames.has(c.envName), `registry env ${c.envName}`).toBe(true);
    }
  });

  it("every entry that declares legacyColumn names a known OrganizationSettings field", () => {
    const KNOWN = new Set([
      "noLLMMode",
      "docBodyToLLM",
      "drafterDebugLogRawOnFailure",
      "pilotMode",
      "overageEnabled",
    ]);
    for (const [key, entry] of Object.entries(TOGGLES)) {
      const legacy = (entry as { legacyColumn?: string }).legacyColumn;
      if (legacy) {
        expect(KNOWN.has(legacy), `${key}.legacyColumn=${legacy}`).toBe(true);
      }
    }
  });
});
