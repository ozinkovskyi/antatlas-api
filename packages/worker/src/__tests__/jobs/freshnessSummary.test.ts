import { describe, it, expect, vi } from "vitest";
import {
  buildSummaryPrompt,
  buildDeterministicSummary,
  appendSourcesFooter,
  assertSourcesAreSubset,
  produceSummary,
  stripTrailingSourcesFooters,
  UnknownSourceIdError,
  type EventEvidence,
  type SignalEvidence,
  type SummaryInput,
} from "../../jobs/freshnessSummary.js";

const evt = (overrides: Partial<EventEvidence>): EventEvidence => ({
  id: "evt-1",
  commitHeadline: "feat: add /widgets",
  authorLogin: "alice",
  authoredAt: new Date("2026-05-01T12:00:00Z"),
  ...overrides,
});

const sig = (overrides: Partial<SignalEvidence>): SignalEvidence => ({
  id: "sig-1",
  changeType: "endpoint_removed",
  pointer: "GET /old",
  before: { method: "GET", path: "/old" },
  after: null,
  ...overrides,
});

const baseInput = (overrides: Partial<SummaryInput> = {}): SummaryInput => ({
  docTitle: "Widgets API",
  freshnessState: "stale",
  matchStatus: "auto_linked",
  matchScore: 62,
  events: [],
  signals: [],
  ...overrides,
});

describe("buildSummaryPrompt (S2.2)", () => {
  it("includes doc title, freshness state, and match confidence", () => {
    const out = buildSummaryPrompt(baseInput({ matchScore: 62 }));
    expect(out).toContain('DOCUMENTATION PAGE: "Widgets API"');
    expect(out).toContain("FRESHNESS STATE: stale");
    expect(out).toContain("MATCH: status=auto_linked, confidence=62/100");
  });

  it("emits all event headlines (up to 10) with ids", () => {
    const events: EventEvidence[] = Array.from({ length: 12 }, (_, i) =>
      evt({ id: `evt-${i}`, commitHeadline: `feat: change ${i}` }),
    );
    const out = buildSummaryPrompt(baseInput({ events }));
    // First 10 included, last 2 omitted (MAX_EVENT_HEADLINES = 10).
    for (let i = 0; i < 10; i++) {
      expect(out).toContain(`id=evt-${i}`);
      expect(out).toContain(`feat: change ${i}`);
    }
    expect(out).not.toContain("id=evt-10");
    expect(out).not.toContain("id=evt-11");
  });

  it("substitutes (no message) when commitHeadline is null", () => {
    const out = buildSummaryPrompt(baseInput({ events: [evt({ commitHeadline: null })] }));
    expect(out).toContain("(no message)");
  });

  it("emits top-3 signal rows with before/after JSON fragments", () => {
    const signals: SignalEvidence[] = [
      sig({ id: "sig-a", changeType: "endpoint_removed", pointer: "GET /old", before: { x: 1 }, after: null }),
      sig({ id: "sig-b", changeType: "param_required_added", pointer: "POST /new",  before: null, after: { y: 2 } }),
      sig({ id: "sig-c", changeType: "schema_field_type_changed", pointer: "User.id", before: "string", after: "number" }),
      sig({ id: "sig-d", changeType: "endpoint_added", pointer: "GET /extra", before: null, after: { z: 3 } }),
    ];
    const out = buildSummaryPrompt(baseInput({ signals }));
    expect(out).toContain("id=sig-a");
    expect(out).toContain("id=sig-b");
    expect(out).toContain("id=sig-c");
    expect(out).not.toContain("id=sig-d");                    // top-3 only
    expect(out).toContain("before: {\"x\":1}");
    expect(out).toContain('after:  {"y":2}');
  });

  it("renders (none) when there are no events or signals", () => {
    const out = buildSummaryPrompt(baseInput({ events: [], signals: [] }));
    expect(out).toContain("COMMITS SINCE DOC WAS LAST UPDATED: (none)");
    expect(out).toContain("BREAKING SPEC SIGNALS: (none)");
  });

  it("asks the model to end with a Sources footer using only provided ids", () => {
    const out = buildSummaryPrompt(baseInput());
    expect(out).toContain("End your response with a Sources line referencing ONLY the IDs above:");
    expect(out).toContain("Sources: events=[<event-ids>], signals=[<signal-ids>]");
  });
});

describe("buildDeterministicSummary (S2.2)", () => {
  it("uses the top signal when available", () => {
    const out = buildDeterministicSummary(baseInput({
      signals: [sig({ pointer: "GET /widgets", changeType: "endpoint_removed" })],
    }));
    expect(out).toMatch(/Doc is stale: endpoint_removed at GET \/widgets\./);
    expect(out).toMatch(/Sources: events=\[\], signals=\[sig-1\]$/);
  });

  it("falls back to the top event headline when no signals", () => {
    const out = buildDeterministicSummary(baseInput({
      events: [evt({ commitHeadline: "fix: token refresh" })],
    }));
    expect(out).toMatch(/Doc is stale: fix: token refresh\./);
    expect(out).toMatch(/Sources: events=\[evt-1\], signals=\[\]$/);
  });

  it("works even with zero evidence (never blank)", () => {
    const out = buildDeterministicSummary(baseInput());
    expect(out).toContain("Doc is stale.");
    expect(out).toMatch(/Sources: events=\[\], signals=\[\]$/);
  });
});

describe("appendSourcesFooter", () => {
  it("appends a footer when none exists", () => {
    const body = "Stale because the widgets endpoint was removed.";
    const out = appendSourcesFooter(body, baseInput({
      events: [evt({ id: "evt-x" })],
      signals: [sig({ id: "sig-y" })],
    }));
    expect(out).toMatch(/Sources: events=\[evt-x\], signals=\[sig-y\]$/);
  });

  it("replaces an existing footer (idempotent)", () => {
    const initial = appendSourcesFooter("Summary text.", baseInput({
      events: [evt({ id: "evt-x" })],
    }));
    const replaced = appendSourcesFooter(initial, baseInput({
      events: [evt({ id: "evt-x" })],
      signals: [sig({ id: "sig-y" })],
    }));
    expect(replaced.match(/Sources:/g)).toHaveLength(1);
    expect(replaced).toMatch(/Sources: events=\[evt-x\], signals=\[sig-y\]$/);
  });
});

describe("assertSourcesAreSubset (CI guard)", () => {
  const input = baseInput({
    events: [evt({ id: "evt-a" }), evt({ id: "evt-b" })],
    signals: [sig({ id: "sig-a" })],
  });

  it("passes when all ids are from the input set", () => {
    const summary = "Foo.\n\nSources: events=[evt-a,evt-b], signals=[sig-a]";
    expect(() => assertSourcesAreSubset(summary, input)).not.toThrow();
  });

  it("passes when the model omits the footer (caller will append)", () => {
    const summary = "Foo (no footer).";
    expect(() => assertSourcesAreSubset(summary, input)).not.toThrow();
  });

  it("passes with an empty subset (model didn't cite anything)", () => {
    const summary = "Foo.\n\nSources: events=[], signals=[]";
    expect(() => assertSourcesAreSubset(summary, input)).not.toThrow();
  });

  it("rejects an invented event id", () => {
    const summary = "Foo.\n\nSources: events=[evt-INVENTED], signals=[]";
    expect(() => assertSourcesAreSubset(summary, input)).toThrow(UnknownSourceIdError);
  });

  it("rejects an invented signal id", () => {
    const summary = "Foo.\n\nSources: events=[evt-a], signals=[sig-INVENTED]";
    expect(() => assertSourcesAreSubset(summary, input)).toThrow(UnknownSourceIdError);
  });

  it("rejects a mix of valid and invented ids", () => {
    const summary = "Foo.\n\nSources: events=[evt-a,evt-z], signals=[sig-a]";
    try {
      assertSourcesAreSubset(summary, input);
      expect.fail("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(UnknownSourceIdError);
      expect((e as UnknownSourceIdError).unknownIds).toEqual(["evt-z"]);
    }
  });
});

describe("produceSummary (S2.2 — integration with the LLM bridge)", () => {
  const input = baseInput({
    events: [evt({ id: "evt-a" })],
    signals: [sig({ id: "sig-a" })],
  });

  it("noLLMMode=true: deterministic summary, no callClaude invocation", async () => {
    const callClaude = vi.fn();
    const result = await produceSummary(input, {
      callClaude,
      systemPrompt: "system",
      noLLMMode: true,
    });
    expect(callClaude).not.toHaveBeenCalled();
    expect(result.fromLLM).toBe(false);
    expect(result.summary).toMatch(/Sources: events=\[evt-a\], signals=\[sig-a\]$/);
  });

  it("happy path: LLM returns text with a valid footer; passed through", async () => {
    const llmOutput = "Endpoint /widgets removed; doc needs update.\n\nSources: events=[evt-a], signals=[sig-a]";
    const callClaude = vi.fn().mockResolvedValue(llmOutput);
    const result = await produceSummary(input, {
      callClaude,
      systemPrompt: "system",
      noLLMMode: false,
    });
    expect(callClaude).toHaveBeenCalledTimes(1);
    expect(result.fromLLM).toBe(true);
    expect(result.summary).toBe(llmOutput);
  });

  it("model omitted footer: we append a correct one (still fromLLM)", async () => {
    const callClaude = vi.fn().mockResolvedValue("Endpoint /widgets removed.");
    const result = await produceSummary(input, {
      callClaude,
      systemPrompt: "system",
      noLLMMode: false,
    });
    expect(result.fromLLM).toBe(true);
    expect(result.summary).toMatch(/Sources: events=\[evt-a\], signals=\[sig-a\]$/);
  });

  it("model invented an id: fall back to deterministic summary (poison rejected)", async () => {
    const callClaude = vi.fn().mockResolvedValue(
      "Endpoint /widgets removed.\n\nSources: events=[evt-INVENTED], signals=[sig-a]",
    );
    const onFailure = vi.fn();
    const result = await produceSummary(input, {
      callClaude,
      systemPrompt: "system",
      noLLMMode: false,
      onLLMFailure: onFailure,
    });
    expect(result.fromLLM).toBe(false);
    expect(result.summary).toMatch(/Sources: events=\[evt-a\], signals=\[sig-a\]$/);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0]![0]).toBeInstanceOf(UnknownSourceIdError);
  });

  it("Claude throws: fall back to deterministic summary, onLLMFailure called", async () => {
    const callClaude = vi.fn().mockRejectedValue(new Error("network blip"));
    const onFailure = vi.fn();
    const result = await produceSummary(input, {
      callClaude,
      systemPrompt: "system",
      noLLMMode: false,
      onLLMFailure: onFailure,
    });
    expect(result.fromLLM).toBe(false);
    expect(result.summary).toContain("Sources:");
    expect(onFailure).toHaveBeenCalledOnce();
  });

  it("Claude returns empty: fall back to deterministic (never blank)", async () => {
    const callClaude = vi.fn().mockResolvedValue("   ");
    const result = await produceSummary(input, {
      callClaude,
      systemPrompt: "system",
      noLLMMode: false,
    });
    expect(result.fromLLM).toBe(false);
    expect(result.summary.trim().length).toBeGreaterThan(0);
  });
});

// Win #28 — strip ANY number of trailing Sources footers. The drafter uses
// this on the fetched Confluence body (so Claude doesn't see old footers)
// AND the writeback uses it before publishing (so Confluence pages never
// accumulate audit-only lines).
describe("stripTrailingSourcesFooters — Win #28", () => {
  it("returns body unchanged when no Sources footer is present", () => {
    const body = "<p>Some content.</p>";
    expect(stripTrailingSourcesFooters(body)).toBe(body);
  });

  it("strips a single trailing Sources footer", () => {
    const body = "<p>Body content.</p>\n\nSources: events=[evt-1], signals=[sig-1]";
    expect(stripTrailingSourcesFooters(body)).toBe("<p>Body content.</p>");
  });

  it("strips MULTIPLE accumulated Sources footers (legacy bug recovery)", () => {
    const body = [
      "<p>Body content.</p>",
      "",
      "Sources: events=[evt-1], signals=[]",
      "",
      "Sources: events=[evt-2], signals=[sig-1]",
      "",
      "Sources: events=[evt-3,evt-4], signals=[]",
    ].join("\n");
    const stripped = stripTrailingSourcesFooters(body);
    expect(stripped).toBe("<p>Body content.</p>");
  });

  it("preserves Sources-like strings that aren't actual trailing footers", () => {
    // A Sources mention IN the body (followed by real content) stays.
    const body = "<p>See Sources: events=[evt-1], signals=[] for details.</p>\n\n<p>More content.</p>";
    expect(stripTrailingSourcesFooters(body)).toBe(body);
  });

  it("is idempotent on already-clean output", () => {
    const clean = "<p>Body.</p>";
    expect(stripTrailingSourcesFooters(stripTrailingSourcesFooters(clean))).toBe(clean);
  });

  it("strips footers with empty arrays", () => {
    const body = "<p>x</p>\n\nSources: events=[], signals=[]";
    expect(stripTrailingSourcesFooters(body)).toBe("<p>x</p>");
  });

  // Win #30 — Confluence wraps the Sources line in <p>...</p> when it
  // stores the published body back as XHTML. The original regex only
  // matched plain-text trailing footers and missed the wrapped variant
  // — Sources lines kept leaking into published pages.
  it("Win #30 — strips Sources wrapped in plain <p>...</p>", () => {
    const body = "<p>content</p><p>Sources: events=[evt-1], signals=[]</p>";
    expect(stripTrailingSourcesFooters(body)).toBe("<p>content</p>");
  });

  it("Win #30 — strips Sources wrapped in <p> with attributes (Confluence local-id)", () => {
    const body =
      '<p>content</p><p local-id="abc-123">Sources: events=[evt-1,evt-2], signals=[sig-1]</p>';
    expect(stripTrailingSourcesFooters(body)).toBe("<p>content</p>");
  });

  it("Win #30 — strips a mixed accumulation (plain + p-wrapped from different publishes)", () => {
    const body = [
      "<p>content</p>",
      "",
      "Sources: events=[evt-1], signals=[]",
      '<p local-id="xyz">Sources: events=[evt-2], signals=[]</p>',
    ].join("\n");
    expect(stripTrailingSourcesFooters(body)).toBe("<p>content</p>");
  });

  it("Win #30 — leaves a <p> that just CONTAINS the word 'Sources' as part of prose alone", () => {
    // A paragraph that mentions "Sources" in normal sentence content should NOT
    // be stripped. The Sources block we strip is EXACTLY `Sources: events=[…], signals=[…]`.
    const body = "<p>See the upstream Sources for details.</p>";
    expect(stripTrailingSourcesFooters(body)).toBe(body);
  });
});
