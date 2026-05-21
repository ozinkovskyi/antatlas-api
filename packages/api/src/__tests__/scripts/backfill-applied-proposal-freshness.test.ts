import { describe, it, expect } from "vitest";
import {
  selectBackfillCandidates,
  formatCandidateTable,
  type ProposalPageRow,
  type BackfillCandidate,
} from "../../../scripts/backfill-applied-proposal-freshness.js";

// Backfill script: closes the gap for proposals applied BEFORE the
// writeback worker started bumping ConfluencePage.lastUpdatedAt +
// enqueuing COMPUTE_FRESHNESS. Tests pin the selector and formatter so
// a refactor can't silently widen or narrow the candidate set.

function row(over: Partial<ProposalPageRow> = {}): ProposalPageRow {
  return {
    proposalId: "prop-1",
    orgId: "org-1",
    status: "applied",
    appliedAt: new Date("2026-05-21T17:18:38Z"),
    pageId: "page-1",
    pageLastUpdatedAt: new Date("2026-04-07T11:16:39Z"), // stale
    ...over,
  };
}

describe("selectBackfillCandidates — the SELECTOR", () => {
  it("returns a candidate when status='applied' AND page is older than appliedAt", () => {
    const out = selectBackfillCandidates([row()]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject<Partial<BackfillCandidate>>({
      proposalId: "prop-1",
      orgId: "org-1",
      pageId: "page-1",
    });
    expect(out[0]!.staleLastUpdatedAt).toEqual(new Date("2026-04-07T11:16:39Z"));
    expect(out[0]!.appliedAt).toEqual(new Date("2026-05-21T17:18:38Z"));
  });

  // Status gate: only `applied` proposals are in scope. Re-firing
  // recompute for `applying`/`open`/`superseded`/`dismissed` would be
  // semantically wrong (the page wasn't necessarily edited yet, or the
  // proposal was rejected).
  it.each(["applying", "open", "superseded", "dismissed"] as const)(
    "EXCLUDES rows with status=%s (not 'applied')",
    (status) => {
      const out = selectBackfillCandidates([row({ status })]);
      expect(out).toHaveLength(0);
    },
  );

  it("EXCLUDES rows missing appliedAt (can't reason about ordering without it)", () => {
    const out = selectBackfillCandidates([row({ appliedAt: null })]);
    expect(out).toHaveLength(0);
  });

  it("EXCLUDES rows missing pageLastUpdatedAt (orphan link — handled separately)", () => {
    const out = selectBackfillCandidates([row({ pageLastUpdatedAt: null })]);
    expect(out).toHaveLength(0);
  });

  it("EXCLUDES rows where pageLastUpdatedAt is AFTER appliedAt (already healthy)", () => {
    // Page was updated AFTER the proposal was applied — the writeback
    // worker already did its job, OR the user clicked "Mark updated"
    // since. Nothing to backfill.
    const out = selectBackfillCandidates([
      row({ pageLastUpdatedAt: new Date("2026-05-21T18:00:00Z") }),
    ]);
    expect(out).toHaveLength(0);
  });

  it("EXCLUDES rows where pageLastUpdatedAt EQUALS appliedAt (no drift — sentinel-equal is OK)", () => {
    // The writeback worker now stamps lastUpdatedAt = now() at the same
    // moment it flips status='applied' + appliedAt=now(). They're equal
    // for any proposal applied AFTER this fix shipped.
    const t = new Date("2026-05-21T17:18:38Z");
    const out = selectBackfillCandidates([row({ appliedAt: t, pageLastUpdatedAt: t })]);
    expect(out).toHaveLength(0);
  });

  it("handles a mixed batch (multiple rows, only the stale ones survive)", () => {
    const out = selectBackfillCandidates([
      row({ proposalId: "stale-1", pageLastUpdatedAt: new Date("2026-04-01T00:00:00Z") }),
      row({ proposalId: "healthy-1", pageLastUpdatedAt: new Date("2026-05-22T00:00:00Z") }),
      row({ proposalId: "stale-2", pageLastUpdatedAt: new Date("2026-03-15T00:00:00Z") }),
      row({ proposalId: "wrong-status", status: "open" }),
    ]);
    expect(out.map((c) => c.proposalId).sort()).toEqual(["stale-1", "stale-2"]);
  });

  // Idempotency: after the script runs in --apply mode, a re-run must
  // find ZERO candidates. We simulate that by setting pageLastUpdatedAt
  // to a time AFTER appliedAt (the post-apply state).
  it("IS IDEMPOTENT — a row that's just been backfilled is no longer a candidate", () => {
    const t = new Date("2026-05-21T17:18:38Z");
    // First pass: stale → candidate.
    const first = selectBackfillCandidates([
      row({ appliedAt: t, pageLastUpdatedAt: new Date("2026-04-07T11:00:00Z") }),
    ]);
    expect(first).toHaveLength(1);
    // After --apply, the page row's lastUpdatedAt has been bumped past
    // appliedAt. Re-run finds nothing.
    const second = selectBackfillCandidates([
      row({ appliedAt: t, pageLastUpdatedAt: new Date(t.getTime() + 100) }),
    ]);
    expect(second).toHaveLength(0);
  });

  it("returns empty array for empty input (no candidates)", () => {
    expect(selectBackfillCandidates([])).toEqual([]);
  });
});

describe("formatCandidateTable — the dry-run OUTPUT FORMAT", () => {
  it("prints a one-liner per candidate with proposalId, pageId, drift in days, appliedAt", () => {
    const out = formatCandidateTable([
      {
        proposalId: "prop-1",
        orgId: "org-1",
        pageId: "page-1",
        staleLastUpdatedAt: new Date("2026-04-07T11:16:39Z"),
        appliedAt: new Date("2026-05-21T17:18:38Z"),
      },
    ]);
    expect(out).toContain("prop-1");
    expect(out).toContain("page-1");
    expect(out).toMatch(/drift=44d/);
    expect(out).toContain("2026-05-21T17:18:38");
  });

  it("renders the empty-set fallback when no candidates remain (after --apply)", () => {
    expect(formatCandidateTable([])).toContain("none");
  });

  it("rounds drift DOWN to whole days (no surprise off-by-one with sub-second variance)", () => {
    // 44 days, 23 hours, 59 minutes → 44 days exactly.
    const stale = new Date("2026-04-07T11:00:00Z");
    const applied = new Date(stale.getTime() + (45 * 24 * 60 * 60 * 1000) - 60_000);
    const out = formatCandidateTable([
      {
        proposalId: "prop-1",
        orgId: "org-1",
        pageId: "page-1",
        staleLastUpdatedAt: stale,
        appliedAt: applied,
      },
    ]);
    expect(out).toMatch(/drift=44d/);
  });
});
