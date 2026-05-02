import { describe, it, expect } from "vitest";
import { decideFreshnessFromEvents } from "../matching/decideFreshnessFromEvents.js";

const DOC_UPDATED = new Date("2026-04-01T00:00:00Z");

const tEvent = (eventId: string, daysAfter: number, weight = 1.0) => ({
  eventId,
  authoredAt: new Date(DOC_UPDATED.getTime() + daysAfter * 86400_000),
  weight,
});

const tBreaking = (signalId: string, daysAfter: number, changeType = "endpoint_removed") => ({
  signalId,
  eventId: `evt-${signalId}`,
  authoredAt: new Date(DOC_UPDATED.getTime() + daysAfter * 86400_000),
  changeType,
  pointer: "POST /orders",
});

describe("decideFreshnessFromEvents — Filter 1 (trust gate)", () => {
  it("returns unknown + no-persist for rejected match", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "rejected",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [],
      breakingSpecSignals: [],
    });
    expect(r.state).toBe("unknown");
    expect(r.shouldPersist).toBe(false);
  });

  it("returns unknown + no-persist for deferred match", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "deferred",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [],
      breakingSpecSignals: [],
    });
    expect(r.shouldPersist).toBe(false);
  });

  it("returns unknown + persist for needs_review", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "needs_review",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 5)],
      breakingSpecSignals: [],
    });
    expect(r.state).toBe("unknown");
    expect(r.shouldPersist).toBe(true);
    expect(r.evidenceEventIds).toEqual([]);
  });

  it("returns unknown + persist for trusted match without target (orphan)", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: false,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 5)],
      breakingSpecSignals: [],
    });
    expect(r.state).toBe("unknown");
    expect(r.shouldPersist).toBe(true);
  });

  it("returns unknown when doc has no lastUpdatedAt timestamp", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: null,
      relevantEvents: [tEvent("e1", 5)],
      breakingSpecSignals: [],
    });
    expect(r.state).toBe("unknown");
    expect(r.shouldPersist).toBe(true);
  });
});

describe("decideFreshnessFromEvents — Filter 3 (breaking spec demote)", () => {
  it("returns stale immediately when ANY breaking spec signal exists", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [],
      breakingSpecSignals: [tBreaking("sig-1", 1)],
    });
    expect(r.state).toBe("stale");
    expect(r.evidenceSignalIds).toEqual(["sig-1"]);
    expect(r.reason).toContain("endpoint_removed");
  });

  it("breaking spec demotes to stale even if recent (date-independent)", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [],
      breakingSpecSignals: [tBreaking("sig-1", 1)],   // only 1 day after doc
    });
    expect(r.state).toBe("stale");
  });

  it("multiple breaking signals are surfaced in evidence + reason", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 1)],
      breakingSpecSignals: [
        tBreaking("sig-1", 1, "endpoint_removed"),
        tBreaking("sig-2", 2, "param_required_added"),
      ],
    });
    expect(r.state).toBe("stale");
    expect(r.evidenceSignalIds).toEqual(["sig-1", "sig-2"]);
    expect(r.evidenceEventIds).toEqual(["e1"]);
    expect(r.reason).toContain("2 breaking spec change");
  });
});

describe("decideFreshnessFromEvents — Filter 4 (temporal split)", () => {
  it("returns fresh when there are no relevant events", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [],
      breakingSpecSignals: [],
    });
    expect(r.state).toBe("fresh");
    expect(r.evidenceEventIds).toEqual([]);
  });

  it("returns drifting when latest event is ≤ 30 days after doc update", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 5), tEvent("e2", 20)],
      breakingSpecSignals: [],
    });
    expect(r.state).toBe("drifting");
    expect(r.daysBehind).toBe(20);
    expect(r.evidenceEventIds).toEqual(["e1", "e2"]);
  });

  it("returns stale when latest event is > 30 days after doc update", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 45)],
      breakingSpecSignals: [],
    });
    expect(r.state).toBe("stale");
    expect(r.daysBehind).toBe(45);
  });

  it("returns fresh when relevant events are <= doc update (defensive)", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [
        // events authored at exactly the doc update time
        { eventId: "e1", authoredAt: DOC_UPDATED, weight: 1.0 },
      ],
      breakingSpecSignals: [],
    });
    expect(r.state).toBe("fresh");
  });

  it("respects custom driftingMaxDays", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 10)],
      breakingSpecSignals: [],
      driftingMaxDays: 7,
    });
    expect(r.state).toBe("stale");        // 10 > 7
  });
});

describe("decideFreshnessFromEvents — evidence pointer carry-through", () => {
  it("returns latestRepoChangeAt = max event date", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 1), tEvent("e2", 7), tEvent("e3", 4)],
      breakingSpecSignals: [],
    });
    expect(r.lastRelevantRepoChangeAt?.getTime()).toBe(
      new Date(DOC_UPDATED.getTime() + 7 * 86400_000).getTime(),
    );
  });

  it("returns latestSpecChangeAt = max breaking-signal date", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [],
      breakingSpecSignals: [tBreaking("s1", 2), tBreaking("s2", 5)],
    });
    expect(r.lastRelevantSpecChangeAt?.getTime()).toBe(
      new Date(DOC_UPDATED.getTime() + 5 * 86400_000).getTime(),
    );
  });
});

describe("decideFreshnessFromEvents — P2.9 evergreen flag", () => {
  it("returns fresh when evergreen=true even with relevant code changes within drift window", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 10), tEvent("e2", 14)],
      breakingSpecSignals: [],
      evergreen: true,
    });
    expect(r.state).toBe("fresh");
    expect(r.reason).toContain("evergreen");
    expect(r.evidenceEventIds).toEqual([]); // no evidence on a fresh evergreen
  });

  it("returns fresh when evergreen=true even with relevant code changes BEYOND drift window", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 100)],
      breakingSpecSignals: [],
      evergreen: true,
    });
    expect(r.state).toBe("fresh");
  });

  it("STILL returns stale when evergreen=true AND a breaking spec change exists", () => {
    // Breaking spec wins over evergreen — a removed endpoint genuinely
    // breaks the doc and the override should not mask it.
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 5)],
      breakingSpecSignals: [tBreaking("s1", 3)],
      evergreen: true,
    });
    expect(r.state).toBe("stale");
    expect(r.evidenceSignalIds).toEqual(["s1"]);
  });

  it("evergreen=false (default) leaves the temporal/relevance filters unchanged", () => {
    const r = decideFreshnessFromEvents({
      matchStatus: "auto_linked",
      hasTarget: true,
      lastDocUpdateAt: DOC_UPDATED,
      relevantEvents: [tEvent("e1", 10)],
      breakingSpecSignals: [],
      // evergreen omitted — default false
    });
    expect(r.state).toBe("drifting");
  });
});
