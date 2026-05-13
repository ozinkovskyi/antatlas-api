import { describe, it, expect } from "vitest";
import {
  rowsToCsv,
  csvCell,
  CSV_COLUMNS,
  summarize,
  type SampleRow,
} from "../../../scripts/sample-prod-proposals.js";

// G1 — pure-function tests for the sampler. We can't easily test the
// `main()` entry without a real DB, but the CSV serializer + summary
// counter are both pure and worth pinning so accidental column changes
// + null-handling regressions surface in CI.

function row(over: Partial<SampleRow> = {}): SampleRow {
  return {
    proposalId: "prop-1",
    orgId: "org-1",
    triggeringState: "stale",
    status: "applied",
    draftModel: "claude-sonnet-4-6",
    draftError: null,
    applyError: null,
    dismissedCategory: null,
    draftedAt: "2026-04-20T08:05:00Z",
    appliedAt: "2026-04-20T09:00:00Z",
    createdAt: "2026-04-20T08:00:00Z",
    ...over,
  };
}

describe("csvCell (G1)", () => {
  it("renders null as an empty cell", () => {
    expect(csvCell(null)).toBe("");
  });

  it("returns plain strings unquoted", () => {
    expect(csvCell("applied")).toBe("applied");
  });

  it("quotes + escapes a string containing a comma", () => {
    expect(csvCell("foo,bar")).toBe('"foo,bar"');
  });

  it("quotes + escapes a string containing a newline (CSV would otherwise break the row)", () => {
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
  });

  it("doubles internal quotes per CSV convention", () => {
    expect(csvCell('she said "yes"')).toBe('"she said ""yes"""');
  });
});

describe("rowsToCsv (G1)", () => {
  it("emits the header in the documented column order", () => {
    const csv = rowsToCsv([row()]);
    const headerLine = csv.split("\n")[0];
    expect(headerLine).toBe(CSV_COLUMNS.join(","));
  });

  // G1 trust verify: no draftBody column. Even a typo that added it
  // should fail this assertion before any reviewer sees the output.
  it("does NOT include a draftBody column", () => {
    expect(CSV_COLUMNS.includes("draftBody" as never)).toBe(false);
    const csv = rowsToCsv([row()]);
    expect(csv).not.toContain("draftBody");
  });

  it("renders null values as empty cells (not 'null' or 'undefined')", () => {
    const csv = rowsToCsv([row({ draftError: null, applyError: null })]);
    expect(csv).not.toContain("null");
    expect(csv).not.toContain("undefined");
  });

  it("includes one row per input + trailing newline", () => {
    const csv = rowsToCsv([row({ proposalId: "p1" }), row({ proposalId: "p2" })]);
    const lines = csv.split("\n");
    // header + 2 data rows + trailing empty (split artifact of trailing \n)
    expect(lines.length).toBe(4);
    expect(lines[lines.length - 1]).toBe("");
  });
});

describe("summarize (G1)", () => {
  it("counts each terminal status independently", () => {
    const result = summarize([
      row({ status: "applied" }),
      row({ status: "applied" }),
      row({ status: "dismissed" }),
      row({ status: "superseded" }),
    ]);
    expect(result).toEqual({ applied: 2, dismissed: 1, superseded: 1 });
  });

  it("ignores non-terminal statuses defensively (sampler query already filters; this is belt-and-suspenders)", () => {
    const result = summarize([
      row({ status: "applied" }),
      row({ status: "open" }),
      row({ status: "applying" }),
    ]);
    expect(result).toEqual({ applied: 1, dismissed: 0, superseded: 0 });
  });
});
