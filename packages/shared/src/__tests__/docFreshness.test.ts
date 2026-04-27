import { describe, expect, it } from "vitest";
import { computeDocFreshness } from "../matching/docFreshness.js";

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

describe("computeDocFreshness — trust gate", () => {
  it("returns unknown + shouldPersist=true for needs_review", () => {
    const r = computeDocFreshness({
      matchStatus: "needs_review",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(10),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("unknown");
    expect(r.shouldPersist).toBe(true);
    expect(r.reason).toContain("not trusted");
  });

  it("returns unknown + shouldPersist=true for unmapped", () => {
    const r = computeDocFreshness({
      matchStatus: "unmapped",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(10),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("unknown");
    expect(r.shouldPersist).toBe(true);
  });

  it("returns unknown + shouldPersist=false for rejected (no row written)", () => {
    const r = computeDocFreshness({
      matchStatus: "rejected",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(50),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("unknown");
    expect(r.shouldPersist).toBe(false);
    expect(r.reason).toContain("rejected");
  });

  it("returns unknown + shouldPersist=false for deferred (no row written)", () => {
    const r = computeDocFreshness({
      matchStatus: "deferred",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(50),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("unknown");
    expect(r.shouldPersist).toBe(false);
  });

  it("returns unknown + shouldPersist=true when matchStatus is null (orphan doc)", () => {
    const r = computeDocFreshness({
      matchStatus: null,
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: null,
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("unknown");
    expect(r.shouldPersist).toBe(true);
  });
});

describe("computeDocFreshness — fresh", () => {
  it("doc updated AFTER repo change → fresh", () => {
    const r = computeDocFreshness({
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(20),
      lastRelevantRepoChangeAt: day(10),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("fresh");
    expect(r.daysBehind).toBe(0);
  });

  it("doc updated SAME day as repo change → fresh", () => {
    const r = computeDocFreshness({
      matchStatus: "confirmed",
      lastDocUpdateAt: day(10),
      lastRelevantRepoChangeAt: day(10),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("fresh");
  });

  it("no repo or spec changes recorded → fresh", () => {
    const r = computeDocFreshness({
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: null,
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("fresh");
    expect(r.reason).toContain("No relevant");
  });
});

describe("computeDocFreshness — drifting", () => {
  it("repo changed 5 days after doc → drifting", () => {
    const r = computeDocFreshness({
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(6),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("drifting");
    expect(r.daysBehind).toBe(5);
    expect(r.reason).toContain("repo");
  });

  it("repo changed exactly DRIFTING_MAX_DAYS (30) after doc → drifting", () => {
    const r = computeDocFreshness({
      matchStatus: "confirmed",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(31),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("drifting");
    expect(r.daysBehind).toBe(30);
  });

  it("custom driftingMaxDays threshold respected", () => {
    const r = computeDocFreshness({
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(11),
      lastRelevantSpecChangeAt: null,
      driftingMaxDays: 7,
    });
    expect(r.state).toBe("stale");
  });
});

describe("computeDocFreshness — stale", () => {
  it("repo changed 31 days after doc → stale (just past drifting threshold)", () => {
    const r = computeDocFreshness({
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(33),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("stale");
    expect(r.daysBehind).toBe(32);
  });

  it("repo changed 200 days after doc → stale", () => {
    const r = computeDocFreshness({
      matchStatus: "confirmed",
      lastDocUpdateAt: new Date("2024-01-01"),
      lastRelevantRepoChangeAt: new Date("2024-07-19"),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("stale");
    expect(r.daysBehind).toBeGreaterThan(180);
  });
});

describe("computeDocFreshness — spec drives drift independently of repo", () => {
  it("spec change drives drifting even when repo is unchanged", () => {
    const r = computeDocFreshness({
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: null,
      lastRelevantSpecChangeAt: day(10),
    });
    expect(r.state).toBe("drifting");
    expect(r.daysBehind).toBe(9);
    expect(r.reason).toContain("spec");
  });

  it("spec change drives stale when far behind doc", () => {
    const r = computeDocFreshness({
      matchStatus: "confirmed",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: null,
      lastRelevantSpecChangeAt: day(60),
    });
    expect(r.state).toBe("stale");
    expect(r.daysBehind).toBe(59);
  });

  it("uses the LATEST of repo/spec change to compute drift", () => {
    const r = computeDocFreshness({
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(5),
      lastRelevantSpecChangeAt: day(50),
    });
    expect(r.state).toBe("stale");
    expect(r.reason).toContain("repo+spec");
  });

  it("doc updated after spec but BEFORE later repo change → still drifting via repo", () => {
    const r = computeDocFreshness({
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(15),
      lastRelevantRepoChangeAt: day(20),
      lastRelevantSpecChangeAt: day(10),
    });
    expect(r.state).toBe("drifting");
    expect(r.daysBehind).toBe(5);
  });
});

describe("computeDocFreshness — edge cases", () => {
  it("no doc update timestamp → unknown + shouldPersist=true", () => {
    const r = computeDocFreshness({
      matchStatus: "auto_linked",
      lastDocUpdateAt: null,
      lastRelevantRepoChangeAt: day(10),
      lastRelevantSpecChangeAt: null,
    });
    expect(r.state).toBe("unknown");
    expect(r.shouldPersist).toBe(true);
    expect(r.reason).toContain("lastUpdatedAt");
  });

  it("preserves all input timestamps in the result", () => {
    const r = computeDocFreshness({
      matchStatus: "auto_linked",
      lastDocUpdateAt: day(1),
      lastRelevantRepoChangeAt: day(5),
      lastRelevantSpecChangeAt: day(7),
    });
    expect(r.lastRelevantRepoChangeAt).toEqual(day(5));
    expect(r.lastRelevantSpecChangeAt).toEqual(day(7));
    expect(r.lastDocUpdateAt).toEqual(day(1));
  });
});
