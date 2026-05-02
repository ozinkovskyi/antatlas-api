import { describe, expect, it } from "vitest";
import {
  DEFAULT_FRESHNESS_CONFIG,
  resolveFreshnessConfig,
} from "../matching/orgConfig.js";

describe("resolveFreshnessConfig", () => {
  it("returns the defaults when settings is null/undefined", () => {
    expect(resolveFreshnessConfig(null)).toEqual(DEFAULT_FRESHNESS_CONFIG);
    expect(resolveFreshnessConfig(undefined)).toEqual(DEFAULT_FRESHNESS_CONFIG);
  });

  it("merges category weights — overridden keys win, missing keys fall through", () => {
    const cfg = resolveFreshnessConfig({
      categoryWeights: { api: 0.8, doc: 0.3 },
    });
    expect(cfg.categoryWeights.api).toBe(0.8);
    expect(cfg.categoryWeights.doc).toBe(0.3);
    expect(cfg.categoryWeights.test).toBe(DEFAULT_FRESHNESS_CONFIG.categoryWeights.test);
    expect(cfg.categoryWeights.config).toBe(DEFAULT_FRESHNESS_CONFIG.categoryWeights.config);
  });

  it("clamps category weights into [0, 1]", () => {
    const cfg = resolveFreshnessConfig({ categoryWeights: { api: 5, doc: -2 } });
    expect(cfg.categoryWeights.api).toBe(1);
    expect(cfg.categoryWeights.doc).toBe(0);
  });

  it("ignores unknown category keys (defensive)", () => {
    const cfg = resolveFreshnessConfig({ categoryWeights: { unknown_category: 0.5 } });
    expect(cfg.categoryWeights).toEqual(DEFAULT_FRESHNESS_CONFIG.categoryWeights);
  });

  it("ignores non-numeric weight values", () => {
    const cfg = resolveFreshnessConfig({ categoryWeights: { api: "hi", doc: NaN } as unknown as Record<string, number> });
    expect(cfg.categoryWeights.api).toBe(DEFAULT_FRESHNESS_CONFIG.categoryWeights.api);
    expect(cfg.categoryWeights.doc).toBe(DEFAULT_FRESHNESS_CONFIG.categoryWeights.doc);
  });

  it("accepts a relevanceThreshold override and clamps to [0, 1]", () => {
    expect(resolveFreshnessConfig({ relevanceThreshold: 0.6 }).relevanceThreshold).toBe(0.6);
    expect(resolveFreshnessConfig({ relevanceThreshold: 99 }).relevanceThreshold).toBe(1);
    expect(resolveFreshnessConfig({ relevanceThreshold: -1 }).relevanceThreshold).toBe(0);
  });

  it("falls back when relevanceThreshold is null/NaN", () => {
    expect(resolveFreshnessConfig({ relevanceThreshold: null }).relevanceThreshold).toBe(
      DEFAULT_FRESHNESS_CONFIG.relevanceThreshold,
    );
    expect(resolveFreshnessConfig({ relevanceThreshold: Number.NaN }).relevanceThreshold).toBe(
      DEFAULT_FRESHNESS_CONFIG.relevanceThreshold,
    );
  });

  it("accepts driftingMaxDays override only when positive integer", () => {
    expect(resolveFreshnessConfig({ driftingMaxDays: 14 }).driftingMaxDays).toBe(14);
    expect(resolveFreshnessConfig({ driftingMaxDays: 0 }).driftingMaxDays).toBe(
      DEFAULT_FRESHNESS_CONFIG.driftingMaxDays,
    );
    expect(resolveFreshnessConfig({ driftingMaxDays: -5 }).driftingMaxDays).toBe(
      DEFAULT_FRESHNESS_CONFIG.driftingMaxDays,
    );
    expect(resolveFreshnessConfig({ driftingMaxDays: 1.5 }).driftingMaxDays).toBe(
      DEFAULT_FRESHNESS_CONFIG.driftingMaxDays,
    );
  });

  it("noLLMMode defaults to false and only flips when explicitly true", () => {
    expect(resolveFreshnessConfig({}).noLLMMode).toBe(false);
    expect(resolveFreshnessConfig({ noLLMMode: false }).noLLMMode).toBe(false);
    expect(resolveFreshnessConfig({ noLLMMode: null }).noLLMMode).toBe(false);
    expect(resolveFreshnessConfig({ noLLMMode: true }).noLLMMode).toBe(true);
  });

  it("treats array values as invalid (no shape coercion)", () => {
    const cfg = resolveFreshnessConfig({ categoryWeights: [0.5, 0.6] });
    expect(cfg.categoryWeights).toEqual(DEFAULT_FRESHNESS_CONFIG.categoryWeights);
  });
});
