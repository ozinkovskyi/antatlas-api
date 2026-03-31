import { describe, it, expect } from "vitest";
import { computeStaleDays, scoreFromStaleDays, isScoreDowngrade } from "../utils/dates.js";

describe("computeStaleDays", () => {
  it("returns 0 when code changed before doc", () => {
    const codeDate = new Date("2024-01-01");
    const docDate = new Date("2024-06-01");
    expect(computeStaleDays(codeDate, docDate)).toBe(0);
  });

  it("returns 0 when code changed same day as doc", () => {
    const same = new Date("2024-03-15");
    expect(computeStaleDays(same, same)).toBe(0);
  });

  it("returns correct days when code is newer than doc", () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-01-11T00:00:00Z"); // 10 days later
    expect(computeStaleDays(codeDate, docDate)).toBe(10);
  });

  it("floors partial days", () => {
    const docDate = new Date("2024-01-01T00:00:00Z");
    const codeDate = new Date("2024-01-02T12:00:00Z"); // 1.5 days
    expect(computeStaleDays(codeDate, docDate)).toBe(1);
  });
});

describe("scoreFromStaleDays", () => {
  it("0 days → fresh", () => expect(scoreFromStaleDays(0)).toBe("fresh"));
  it("7 days → fresh", () => expect(scoreFromStaleDays(7)).toBe("fresh"));
  it("8 days → drifting", () => expect(scoreFromStaleDays(8)).toBe("drifting"));
  it("30 days → drifting", () => expect(scoreFromStaleDays(30)).toBe("drifting"));
  it("31 days → stale", () => expect(scoreFromStaleDays(31)).toBe("stale"));
  it("90 days → stale", () => expect(scoreFromStaleDays(90)).toBe("stale"));
  it("91 days → dead", () => expect(scoreFromStaleDays(91)).toBe("dead"));
  it("365 days → dead", () => expect(scoreFromStaleDays(365)).toBe("dead"));
});

describe("isScoreDowngrade", () => {
  it("fresh → drifting is a downgrade", () => expect(isScoreDowngrade("fresh", "drifting")).toBe(true));
  it("fresh → stale is a downgrade", () => expect(isScoreDowngrade("fresh", "stale")).toBe(true));
  it("fresh → dead is a downgrade", () => expect(isScoreDowngrade("fresh", "dead")).toBe(true));
  it("drifting → stale is a downgrade", () => expect(isScoreDowngrade("drifting", "stale")).toBe(true));
  it("stale → dead is a downgrade", () => expect(isScoreDowngrade("stale", "dead")).toBe(true));

  it("drifting → fresh is not a downgrade", () => expect(isScoreDowngrade("drifting", "fresh")).toBe(false));
  it("stale → drifting is not a downgrade", () => expect(isScoreDowngrade("stale", "drifting")).toBe(false));
  it("dead → stale is not a downgrade", () => expect(isScoreDowngrade("dead", "stale")).toBe(false));
  it("same score is not a downgrade", () => {
    expect(isScoreDowngrade("fresh", "fresh")).toBe(false);
    expect(isScoreDowngrade("dead", "dead")).toBe(false);
  });
});
