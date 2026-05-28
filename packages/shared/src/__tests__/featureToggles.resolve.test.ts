// ADR-004 — unit tests for resolveToggle / resolveAllToggles.
//
// Pure resolver tests. No Prisma, no API server. The resolver is the
// load-bearing piece; if precedence is wrong here, every call site
// silently returns the wrong toggle value.

import { describe, it, expect } from "vitest";
import {
  resolveToggle,
  resolveAllToggles,
  traceResolution,
  deriveEnabledMirror,
  ToggleResolutionError,
} from "../featureToggles/resolve.js";
import { TOGGLES, isToggleKey } from "../featureToggles/registry.js";

describe("resolveToggle precedence", () => {
  it("returns registry default when no override / column / env present", () => {
    expect(resolveToggle("CONFLUENCE_DRAFT_WRITEBACK", { env: {} })).toBe(false);
    expect(resolveToggle("PILOT_MODE", { env: {} })).toBe(true);  // default true
    expect(resolveToggle("NO_LLM_MODE", { env: {} })).toBe(false);
  });

  it("env override beats default", () => {
    expect(
      resolveToggle("CONFLUENCE_DRAFT_WRITEBACK", {
        env: { ENABLE_CONFLUENCE_DRAFT_WRITEBACK: "true" },
      }),
    ).toBe(true);
    expect(
      resolveToggle("CONFLUENCE_DRAFT_WRITEBACK", {
        env: { ENABLE_CONFLUENCE_DRAFT_WRITEBACK: "false" },
      }),
    ).toBe(false);
  });

  it("legacy column beats env, default (for migrated toggles)", () => {
    // PILOT_MODE is migrated with legacyColumn=pilotMode and default true.
    expect(
      resolveToggle("PILOT_MODE", {
        legacySettings: { pilotMode: false },
        env: {},
      }),
    ).toBe(false);
  });

  it("org override beats legacy column, env, default", () => {
    expect(
      resolveToggle("DOC_BODY_TO_LLM", {
        orgOverride: { key: "DOC_BODY_TO_LLM", value: true },
        legacySettings: { docBodyToLLM: false },
        env: {},
      }),
    ).toBe(true);
  });

  it("org override is ignored when entry.orgOverridable=false", () => {
    // CONFLUENCE_DRAFT_WRITEBACK is a global release toggle — no per-org.
    expect(
      resolveToggle("CONFLUENCE_DRAFT_WRITEBACK", {
        orgOverride: { key: "CONFLUENCE_DRAFT_WRITEBACK", value: true },
        env: {},
      }),
    ).toBe(false);
  });

  it("null/undefined values fall through, do not short-circuit", () => {
    expect(
      resolveToggle("DOC_BODY_TO_LLM", {
        orgOverride: { key: "DOC_BODY_TO_LLM", value: null },
        legacySettings: { docBodyToLLM: true },
        env: {},
      }),
    ).toBe(true);  // falls through to legacy column
  });

  it("env parsing — empty / unrecognised value falls through to default", () => {
    expect(
      resolveToggle("CONFLUENCE_DRAFT_WRITEBACK", {
        env: { ENABLE_CONFLUENCE_DRAFT_WRITEBACK: "" },
      }),
    ).toBe(false);  // empty = unset
    expect(
      resolveToggle("CONFLUENCE_DRAFT_WRITEBACK", {
        env: { ENABLE_CONFLUENCE_DRAFT_WRITEBACK: "yes" },
      }),
    ).toBe(false);  // unrecognised = default
  });
});

describe("resolveToggle type validation", () => {
  it("throws ToggleResolutionError when org override value type mismatches", () => {
    expect(() =>
      resolveToggle("DOC_BODY_TO_LLM", {
        orgOverride: { key: "DOC_BODY_TO_LLM", value: "true" as unknown },
        env: {},
      }),
    ).toThrow(ToggleResolutionError);
  });

  it("throws when legacy column value type mismatches", () => {
    expect(() =>
      resolveToggle("PILOT_MODE", {
        legacySettings: { pilotMode: "true" as unknown },
        env: {},
      }),
    ).toThrow(ToggleResolutionError);
  });
});

describe("resolveAllToggles", () => {
  it("returns one entry per registered toggle with the right source", () => {
    const result = resolveAllToggles({
      overrides: [{ key: "DOC_BODY_TO_LLM", value: true }],
      legacySettings: { pilotMode: false, noLLMMode: true },
      env: { ENABLE_CONFLUENCE_DRAFT_WRITEBACK: "true" },
    });

    const byKey = new Map(result.map((r) => [r.key, r]));
    expect(byKey.size).toBe(Object.keys(TOGGLES).length);

    expect(byKey.get("DOC_BODY_TO_LLM")).toEqual({
      key: "DOC_BODY_TO_LLM",
      value: true,
      source: "orgOverride",
    });
    expect(byKey.get("PILOT_MODE")).toEqual({
      key: "PILOT_MODE",
      value: false,
      source: "legacyColumn",
    });
    expect(byKey.get("NO_LLM_MODE")).toEqual({
      key: "NO_LLM_MODE",
      value: true,
      source: "legacyColumn",
    });
    expect(byKey.get("CONFLUENCE_DRAFT_WRITEBACK")).toEqual({
      key: "CONFLUENCE_DRAFT_WRITEBACK",
      value: true,
      source: "env",
    });
    expect(byKey.get("BILLING_OVERAGE_ENABLED")).toEqual({
      key: "BILLING_OVERAGE_ENABLED",
      value: false,
      source: "default",
    });
  });
});

describe("traceResolution returns the producing tier", () => {
  it("default", () => {
    expect(traceResolution("CONFLUENCE_DRAFT_WRITEBACK", { env: {} }).source).toBe("default");
  });
  it("env", () => {
    expect(
      traceResolution("CONFLUENCE_DRAFT_WRITEBACK", {
        env: { ENABLE_CONFLUENCE_DRAFT_WRITEBACK: "true" },
      }).source,
    ).toBe("env");
  });
  it("legacyColumn", () => {
    expect(
      traceResolution("PILOT_MODE", {
        legacySettings: { pilotMode: false },
        env: {},
      }).source,
    ).toBe("legacyColumn");
  });
  it("orgOverride", () => {
    expect(
      traceResolution("DOC_BODY_TO_LLM", {
        orgOverride: { key: "DOC_BODY_TO_LLM", value: true },
        legacySettings: { docBodyToLLM: false },
        env: {},
      }).source,
    ).toBe("orgOverride");
  });
});

describe("registry surface", () => {
  it("isToggleKey gates by registry membership", () => {
    expect(isToggleKey("DOC_BODY_TO_LLM")).toBe(true);
    expect(isToggleKey("NOPE_NOT_REAL")).toBe(false);
  });

  it("every entry has a description and a valid kind", () => {
    const KINDS = new Set(["release", "operational", "entitlement", "experiment"]);
    for (const [key, entry] of Object.entries(TOGGLES)) {
      expect(entry.description.length, `${key}.description`).toBeGreaterThan(0);
      expect(KINDS.has(entry.kind), `${key}.kind=${entry.kind}`).toBe(true);
    }
  });

  it("release toggles declare a sunset date", () => {
    for (const [key, entry] of Object.entries(TOGGLES)) {
      if (entry.kind === "release") {
        expect(entry.sunset, `${key}.sunset`).toBeDefined();
      }
    }
  });
});

describe("deriveEnabledMirror", () => {
  it("mirrors boolean value", () => {
    expect(deriveEnabledMirror(true, "boolean")).toBe(true);
    expect(deriveEnabledMirror(false, "boolean")).toBe(false);
  });
  it("returns null for non-boolean toggles", () => {
    expect(deriveEnabledMirror(42, "number")).toBe(null);
    expect(deriveEnabledMirror("hi", "string")).toBe(null);
  });
});
