import { describe, it, expect } from "vitest";
import { DocProposalStatus } from "@prisma/client";

// F3 (A1) smoke test for the DocProposalStatus enum.
//
// The state machine (memo project_impact_feature_system_design.md §3) depends
// on these exact values existing — both the API approve route (C2) and the
// drafter (B1) reference them as compile-time string literals. A silent
// rename would break the worker without a type error at the Prisma boundary.
//
// Adding/removing/renaming values requires:
//   1. A migration with the corresponding ALTER TYPE.
//   2. Updates to maybeCreateProposal, the drafter, the writeback worker,
//      and the API approve handler.
//   3. An update to this test and the system-design memo.

describe("DocProposalStatus enum (F3 A1)", () => {
  it("has exactly the 5 documented values", () => {
    expect(new Set(Object.values(DocProposalStatus))).toEqual(
      new Set([
        "open",        // existing — proposal created, drafter may or may not have run
        "dismissed",   // existing — user rejected, or auto-closed on → fresh
        "applied",     // existing (was dead code; F3b finally writes it)
        "applying",    // F3b — approve clicked, writeback worker in flight
        "superseded",  // F3 — new breaking signal arrived OR Confluence page deleted mid-flight
      ]),
    );
  });

  it("does NOT contain typo'd or legacy values that would silently no-op the state machine", () => {
    const values = new Set<string>(Object.values(DocProposalStatus));
    // These would each be plausible-looking typos; the state machine treats
    // unknown statuses as terminal-no-op. Pin the negatives explicitly so
    // a future rename trips the test.
    for (const typo of ["applyed", "supersded", "open_review", "pending"]) {
      expect(values.has(typo)).toBe(false);
    }
  });

  it("'applied' and 'superseded' are terminal — never the source of another transition", () => {
    // This is a documentation-of-intent test. The actual enforcement lives
    // in the writeProposalDraftToConfluence worker (F1) and the drafter
    // supersede rule (B1), both of which check status BEFORE acting.
    // If this test ever has reason to mutate, the corresponding worker
    // code needs a parallel update — that's the trigger.
    const TERMINAL = new Set(["applied", "dismissed", "superseded"] as const);
    const NON_TERMINAL = new Set(["open", "applying"] as const);
    for (const v of TERMINAL) {
      expect(Object.values(DocProposalStatus)).toContain(v);
    }
    for (const v of NON_TERMINAL) {
      expect(Object.values(DocProposalStatus)).toContain(v);
    }
  });
});
