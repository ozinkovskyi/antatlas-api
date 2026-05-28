import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS,
  getDefaultMonthlyTokenQuota,
} from "../constants.js";

describe("getDefaultMonthlyTokenQuota", () => {
  let original: string | undefined;

  beforeEach(() => {
    original = process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS;
    delete process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS;
  });

  afterEach(() => {
    if (original === undefined) {
      delete process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS;
    } else {
      process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS = original;
    }
  });

  it("returns the baked-in default (5M) when env var is unset", () => {
    expect(getDefaultMonthlyTokenQuota()).toBe(10_000_000);
    expect(DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS).toBe(10_000_000);
  });

  it("honors a numeric env override", () => {
    process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS = "8000000";
    expect(getDefaultMonthlyTokenQuota()).toBe(8_000_000);
  });

  it("ignores a non-numeric env value and falls back to default", () => {
    process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS = "not-a-number";
    expect(getDefaultMonthlyTokenQuota()).toBe(10_000_000);
  });

  it("ignores zero and negative env values (positive required)", () => {
    process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS = "0";
    expect(getDefaultMonthlyTokenQuota()).toBe(10_000_000);
    process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS = "-1000000";
    expect(getDefaultMonthlyTokenQuota()).toBe(10_000_000);
  });

  it("re-reads env on every call (no boot-time caching)", () => {
    process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS = "6000000";
    expect(getDefaultMonthlyTokenQuota()).toBe(6_000_000);
    process.env.DEFAULT_MONTHLY_TOKEN_QUOTA_TOKENS = "9000000";
    expect(getDefaultMonthlyTokenQuota()).toBe(9_000_000);
  });
});
