import { describe, it, expect } from "vitest";
import {
  selectOrphans,
  formatOrphan,
  type OrphanedProposalRow,
} from "../../../scripts/enqueue-drafter-for-orphaned-proposals.js";

// Operator-script tests: pin the orphan-selection contract so a future
// refactor can't accidentally re-fire the drafter against rows that have
// already abstained (draftError set) or already succeeded (draftedAt set).
// The Prisma + Redis enqueue path in main() is exercised manually per the
// runbook; this file covers the pure selector + formatter.

function row(over: Partial<OrphanedProposalRow> = {}): OrphanedProposalRow {
  return {
    id: "7079f23b-eee9-49bf-8412-4fd1feca5cfa",
    orgId: "32a1d3f1-e683-40d7-8605-93ff3f0d3c20",
    status: "open",
    draftedAt: null,
    draftError: null,
    triggeringState: "drifting",
    createdAt: new Date("2026-05-21T21:22:28Z"),
    docTitle: "todo-api — Technical Documentation",
    ...over,
  };
}

describe("selectOrphans", () => {
  it("picks rows that are open with both draftedAt and draftError null", () => {
    const orphans = selectOrphans([row()]);
    expect(orphans).toHaveLength(1);
    expect(orphans[0]).toEqual({
      id: "7079f23b-eee9-49bf-8412-4fd1feca5cfa",
      orgId: "32a1d3f1-e683-40d7-8605-93ff3f0d3c20",
      triggeringState: "drifting",
      createdAt: new Date("2026-05-21T21:22:28Z"),
      docTitle: "todo-api — Technical Documentation",
    });
  });

  it("excludes rows where the drafter has already produced a body (draftedAt set)", () => {
    const orphans = selectOrphans([
      row({ id: "drafted-1", draftedAt: new Date("2026-05-21T22:00:00Z") }),
    ]);
    expect(orphans).toHaveLength(0);
  });

  it("excludes rows where the drafter has explicitly abstained (draftError set)", () => {
    // Each abstain reason from DraftErrorReason must be excluded — the script
    // must never re-fire a deliberate abstain (cost waste, plus the same
    // gate will trigger again immediately).
    const reasons = [
      "no-consent",
      "low-confidence",
      "evergreen",
      "macro-bearing",
      "oversized",
      "budget-exhausted",
      "invalid-output",
    ];
    for (const draftError of reasons) {
      const orphans = selectOrphans([row({ id: `abstain-${draftError}`, draftError })]);
      expect(orphans, `should exclude draftError=${draftError}`).toHaveLength(0);
    }
  });

  // Non-open proposals are out of scope: the drafter would either re-do
  // committed work (applied / applying) or operate on a row a reviewer
  // already rejected (dismissed / superseded).
  it.each(["applying", "applied", "superseded", "dismissed"])(
    "excludes rows whose status is %s",
    (status) => {
      const orphans = selectOrphans([row({ status })]);
      expect(orphans).toHaveLength(0);
    },
  );

  it("returns multiple orphans in input order", () => {
    const orphans = selectOrphans([
      row({ id: "orphan-1", docTitle: "Doc A" }),
      row({ id: "drafted", draftedAt: new Date() }), // excluded
      row({ id: "orphan-2", docTitle: "Doc B" }),
      row({ id: "abstained", draftError: "evergreen" }), // excluded
      row({ id: "orphan-3", docTitle: "Doc C" }),
    ]);
    expect(orphans.map((o) => o.id)).toEqual(["orphan-1", "orphan-2", "orphan-3"]);
  });

  it("returns an empty array when no rows match", () => {
    expect(selectOrphans([])).toEqual([]);
    expect(
      selectOrphans([
        row({ id: "drafted", draftedAt: new Date() }),
        row({ id: "abstained", draftError: "no-consent" }),
      ]),
    ).toEqual([]);
  });

  it("preserves triggeringState verbatim (drifting vs stale)", () => {
    const orphans = selectOrphans([
      row({ id: "drift", triggeringState: "drifting" }),
      row({ id: "stale", triggeringState: "stale" }),
    ]);
    expect(orphans.map((o) => o.triggeringState)).toEqual(["drifting", "stale"]);
  });
});

describe("formatOrphan", () => {
  it("produces the canonical one-liner: id, title, state, ISO timestamp", () => {
    const line = formatOrphan({
      id: "7079f23b-eee9-49bf-8412-4fd1feca5cfa",
      orgId: "org-1",
      triggeringState: "drifting",
      createdAt: new Date("2026-05-21T21:22:28Z"),
      docTitle: "todo-api — Technical Documentation",
    });
    expect(line).toBe(
      "7079f23b-eee9-49bf-8412-4fd1feca5cfa  todo-api — Technical Documentation  drifting  2026-05-21T21:22:28.000Z",
    );
  });
});
