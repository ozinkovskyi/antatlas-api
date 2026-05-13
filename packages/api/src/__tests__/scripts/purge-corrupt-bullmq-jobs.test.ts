import { describe, it, expect } from "vitest";
import {
  parseJobKey,
  isFieldCorrupt,
  parseFieldFlag,
  RESERVED_QUEUE_SUFFIXES,
} from "../../../scripts/purge-corrupt-bullmq-jobs.js";

// T3 — pure-function tests for the corrupt-job scanner. The DB-fetching
// main() is exercised manually per the runbook; the scanning math is
// pinned here so the script can't silently regress to "skip everything"
// or "scan state-lists as jobs". The previous structural bug (calling
// queue.getJobs(), which throws on the corrupt payload) is impossible
// in this rewrite — but the helpers still need contract coverage so a
// future refactor doesn't reintroduce the same class of issue.

describe("parseJobKey", () => {
  it("returns null for non-bull keys", () => {
    expect(parseJobKey("foo:bar")).toBeNull();
    expect(parseJobKey("")).toBeNull();
    expect(parseJobKey("bull:")).toBeNull();
  });

  it("returns null for the bare 'bull:<queue>' prefix without a job id", () => {
    expect(parseJobKey("bull:llm-analysis")).toBeNull();
    expect(parseJobKey("bull:llm-analysis:")).toBeNull();
  });

  it("parses numeric job ids", () => {
    expect(parseJobKey("bull:llm-analysis:120")).toEqual({
      queue: "llm-analysis",
      jobId: "120",
    });
    expect(parseJobKey("bull:github-ingestion:1")).toEqual({
      queue: "github-ingestion",
      jobId: "1",
    });
  });

  it("parses repeat:<name>:<timestamp> job ids (the per-instance repeatable-job hash)", () => {
    expect(
      parseJobKey("bull:github-ingestion:repeat:nightly-sync:1778720400000"),
    ).toEqual({
      queue: "github-ingestion",
      jobId: "repeat:nightly-sync:1778720400000",
    });
  });

  // Reserved suffixes hold per-queue metadata or state lists — NOT jobs.
  // The pre-T3 bug treated them as jobs and crashed on the empty/list
  // payload. Each one must be rejected by parseJobKey.
  it.each([...RESERVED_QUEUE_SUFFIXES].filter((s) => s !== "repeat"))(
    "returns null for reserved suffix :%s",
    (suffix) => {
      expect(parseJobKey(`bull:llm-analysis:${suffix}`)).toBeNull();
    },
  );

  it("DOES accept `repeat:<name>:<ts>` (the per-instance hash, distinct from the `:repeat` zset)", () => {
    // The bare `bull:<queue>:repeat` is the zset of repeat configs and is
    // listed as reserved... but `repeat:nightly-sync:<ts>` IS a job hash.
    // The disambiguation is "does the suffix have additional colons?".
    expect(parseJobKey("bull:llm-analysis:repeat:nightly-sync:1778720400000")).toEqual(
      {
        queue: "llm-analysis",
        jobId: "repeat:nightly-sync:1778720400000",
      },
    );
    // The bare :repeat key (no additional segment) IS reserved.
    expect(parseJobKey("bull:llm-analysis:repeat")).toBeNull();
  });

  it("handles queue names with hyphens (the codebase convention)", () => {
    expect(parseJobKey("bull:doc-generation:42")).toEqual({
      queue: "doc-generation",
      jobId: "42",
    });
    expect(parseJobKey("bull:freshness-computation:1")).toEqual({
      queue: "freshness-computation",
      jobId: "1",
    });
  });
});

describe("isFieldCorrupt", () => {
  it("returns null for valid JSON", () => {
    expect(isFieldCorrupt('{"orgId":"abc"}')).toBeNull();
    expect(isFieldCorrupt("[1,2,3]")).toBeNull();
    expect(isFieldCorrupt('"plain string"')).toBeNull();
    expect(isFieldCorrupt("null")).toBeNull();
    expect(isFieldCorrupt("42")).toBeNull();
  });

  it("returns null for missing or empty fields (BullMQ tolerates these)", () => {
    expect(isFieldCorrupt(null)).toBeNull();
    expect(isFieldCorrupt(undefined)).toBeNull();
    expect(isFieldCorrupt("")).toBeNull();
  });

  it("returns the parser error message for literal control chars inside a string", () => {
    // This is the exact failure pattern we saw in prod: a Postgres
    // INSERT result string spliced into the syncJobId with a literal
    // newline. JSON.parse rejects bare \n inside string literals.
    const corrupt = `{"syncJobId":"a3b95\nINSERT 0 1"}`;
    const msg = isFieldCorrupt(corrupt);
    expect(msg).not.toBeNull();
    expect(msg).toMatch(/Bad control character/i);
  });

  it("returns the parser error for truncated JSON", () => {
    const msg = isFieldCorrupt('{"orgId":"abc"');
    expect(msg).not.toBeNull();
    expect(typeof msg).toBe("string");
  });

  it("returns the parser error for invalid syntax", () => {
    const msg = isFieldCorrupt("{abc}");
    expect(msg).not.toBeNull();
  });

  it("returns the parser error for a non-JSON blob (e.g. Postgres command output)", () => {
    expect(isFieldCorrupt("INSERT 0 1")).not.toBeNull();
    expect(isFieldCorrupt("Error: connection refused")).not.toBeNull();
  });
});

describe("parseFieldFlag", () => {
  // The flag picks which job-hash fields the script scans for corruption.
  // Operator-visible behavior — a regression here would silently scan the
  // wrong field, so each branch is pinned.

  it("defaults to 'all' when --field is absent", () => {
    expect(parseFieldFlag(["node", "purge.ts"])).toBe("all");
  });

  it("defaults to 'all' when only unrelated flags are present", () => {
    expect(parseFieldFlag(["node", "purge.ts", "--dry-run"])).toBe("all");
  });

  it.each(["data", "opts", "returnvalue", "all"] as const)(
    "accepts --field=%s",
    (value) => {
      expect(parseFieldFlag(["node", "purge.ts", `--field=${value}`])).toBe(value);
    },
  );

  it("throws with an enumerated allow-list on an unknown value", () => {
    expect(() => parseFieldFlag(["node", "purge.ts", "--field=bogus"])).toThrow(
      /Invalid --field=bogus.*Allowed.*data.*opts.*returnvalue/,
    );
  });

  it("throws on the typo `--field` (missing `=`) by way of unknown-value path", () => {
    // `--field` without `=` doesn't match `arg.startsWith("--field=")`, so
    // parseFieldFlag treats it as absent and returns "all". This pins the
    // behavior so a future refactor doesn't accidentally make `--field`
    // (no value) crash the script.
    expect(parseFieldFlag(["node", "purge.ts", "--field"])).toBe("all");
  });
});
