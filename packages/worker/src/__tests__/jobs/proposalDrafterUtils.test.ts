import { describe, it, expect, beforeEach } from "vitest";
import {
  MAX_DRAFT_BODY_BYTES,
  FORBIDDEN_TAG_PREFIXES,
  validateDraftBody,
  checkByteSize,
  checkXhtmlWellFormed,
  checkNoForbiddenMacros,
  findForbiddenTagName,
  InMemoryTokenLedger,
  extractMacros,
  reinjectMacros,
  SentinelMismatchError,
  MACRO_SENTINEL_PREFIX,
  MACRO_SENTINEL_SUFFIX,
  sliceAroundError,
  SLICE_AROUND_ERROR_RADIUS,
  computeMaxOutputTokens,
  OUTPUT_BYTES_PER_TOKEN_ESTIMATE,
  OUTPUT_TOKEN_HEADROOM,
  chooseDrafterRole,
  DRAFTER_FAST_MAX_BODY_BYTES,
  DRAFTER_FAST_MAX_EVENTS,
  DRAFTER_FAST_MIN_MATCH_SCORE,
  parsePatchOutput,
  applyPatches,
  stripMarkdownFences,
  autoRepairXhtml,
  assertStructuralConstraints,
  offsetFromLineCol,
  parseExpectClosingTagError,
} from "../../jobs/proposalDrafterUtils.js";
import { PROPOSAL_DRAFT_SYSTEM_PROMPT } from "../../integrations/claude.client.js";

// F3 (A2) — pure-function unit tests for the drafter utilities.
//
// These functions are composed by B1 (the drafter worker). Every reject
// path must be covered here because B1's unit tests will assume the
// validator catches its own categories. Coverage target: ≥90% for
// validateDraftBody and its sub-checks.

const REPEAT = (s: string, n: number): string => s.repeat(n);

// ────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────

describe("MAX_DRAFT_BODY_BYTES", () => {
  it("is exactly 100000 (raised 2026-05-13 from 50K after a 54KB Confluence page abstained)", () => {
    expect(MAX_DRAFT_BODY_BYTES).toBe(100_000);
  });
});

describe("FORBIDDEN_TAG_PREFIXES", () => {
  it("locks the exact prefix list — ac: + ri: (Confluence macros and resources)", () => {
    expect([...FORBIDDEN_TAG_PREFIXES]).toEqual(["ac:", "ri:"]);
  });
});

// ────────────────────────────────────────────────────────────────────
// checkByteSize
// ────────────────────────────────────────────────────────────────────

describe("checkByteSize", () => {
  it("passes when body is well under the cap", () => {
    expect(checkByteSize("<p>tiny</p>")).toEqual({ ok: true });
  });

  it("passes exactly at the cap (boundary, inclusive)", () => {
    const body = REPEAT("x", MAX_DRAFT_BODY_BYTES);
    expect(checkByteSize(body)).toEqual({ ok: true });
  });

  it("rejects one byte over the cap with reason=oversized + actual byte count in detail", () => {
    const body = REPEAT("x", MAX_DRAFT_BODY_BYTES + 1);
    const result = checkByteSize(body);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("oversized");
      expect(result.detail).toContain(`${MAX_DRAFT_BODY_BYTES + 1} bytes`);
      expect(result.detail).toContain(`cap is ${MAX_DRAFT_BODY_BYTES}`);
    }
  });

  it("counts UTF-8 bytes correctly for multi-byte characters", () => {
    // "你好" = 6 bytes UTF-8. So MAX_DRAFT_BODY_BYTES / 6 chars sits well
    // under the cap; double that pushes over.
    const halfFull = REPEAT("你好", Math.floor(MAX_DRAFT_BODY_BYTES / 6));
    expect(checkByteSize(halfFull)).toEqual({ ok: true });
    const overFull = REPEAT("你好", Math.floor(MAX_DRAFT_BODY_BYTES / 6) + 100);
    expect(checkByteSize(overFull).ok).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// checkXhtmlWellFormed
// ────────────────────────────────────────────────────────────────────

describe("checkXhtmlWellFormed", () => {
  it("passes empty body (no tags at all)", () => {
    expect(checkXhtmlWellFormed("")).toEqual({ ok: true });
  });

  it("passes plain text with no tags", () => {
    expect(checkXhtmlWellFormed("just words, no tags here")).toEqual({ ok: true });
  });

  it("passes a single well-formed element", () => {
    expect(checkXhtmlWellFormed("<p>hello</p>")).toEqual({ ok: true });
  });

  it("passes a nested allowed structure with attributes", () => {
    const xhtml = `<h2>Endpoints</h2><ul><li><code>GET /items</code></li></ul>`;
    expect(checkXhtmlWellFormed(xhtml)).toEqual({ ok: true });
  });

  it("passes a multi-top-level fragment (the wrapper handles bare fragments)", () => {
    const xhtml = `<p>one</p><p>two</p><p>three</p>`;
    expect(checkXhtmlWellFormed(xhtml)).toEqual({ ok: true });
  });

  it("passes self-closing void elements like <br/>", () => {
    expect(checkXhtmlWellFormed("<p>a<br/>b</p>")).toEqual({ ok: true });
  });

  it("rejects unbalanced opening tag (unclosed <p>)", () => {
    const result = checkXhtmlWellFormed("<p>unclosed");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("malformed-xhtml");
  });

  it("rejects mismatched closing tag (<p>...</span>)", () => {
    const result = checkXhtmlWellFormed("<p>oops</span>");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("malformed-xhtml");
  });

  it("rejects unterminated attribute value", () => {
    const result = checkXhtmlWellFormed(`<p class="oops>broken</p>`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("malformed-xhtml");
  });
});

// ────────────────────────────────────────────────────────────────────
// checkNoForbiddenMacros — the central trust check
// ────────────────────────────────────────────────────────────────────

describe("checkNoForbiddenMacros", () => {
  it("passes plain XHTML with no namespaced tags", () => {
    const xhtml = `<h2>Title</h2><p>Some text. <strong>Bold.</strong></p>`;
    expect(checkNoForbiddenMacros(xhtml)).toEqual({ ok: true });
  });

  it("rejects <ac:structured-macro> at top level", () => {
    const result = checkNoForbiddenMacros(`<ac:structured-macro ac:name="info"/>`);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("macro-bearing");
      expect(result.detail).toMatch(/ac:structured-macro/i);
    }
  });

  it("rejects <ac:macro> nested deep inside allowed tags", () => {
    const result = checkNoForbiddenMacros(`<p>before <ul><li><ac:macro/></li></ul> after</p>`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("macro-bearing");
  });

  it("rejects <ri:url> (resource identifier prefix)", () => {
    const result = checkNoForbiddenMacros(`<p>see <ri:url ri:value="https://x"/> details</p>`);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("macro-bearing");
      expect(result.detail).toMatch(/ri:url/i);
    }
  });

  it("rejects when ANY of multiple forbidden tags is present", () => {
    const result = checkNoForbiddenMacros(`<p>fine</p><ac:plain-text-body>not fine</ac:plain-text-body>`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("macro-bearing");
  });

  it("rejects mixed-case prefix variants — <AC:Foo>, <Ri:Bar>", () => {
    const result1 = checkNoForbiddenMacros(`<AC:Macro/>`);
    expect(result1.ok).toBe(false);
    const result2 = checkNoForbiddenMacros(`<Ri:Page ri:content-title="x"/>`);
    expect(result2.ok).toBe(false);
  });

  it("does NOT reject entity-encoded macro text like &lt;ac:macro/&gt;", () => {
    // Entity-encoded forms are TEXT, not parsed tags. Confluence's
    // renderer treats them as text too. Allowing them through is safe.
    const xhtml = `<p>This page mentions &lt;ac:macro/&gt; as an example.</p>`;
    expect(checkNoForbiddenMacros(xhtml)).toEqual({ ok: true });
  });

  it("returns ok=true on malformed input (well-formed gate runs first in validateDraftBody)", () => {
    // Direct call on bad input shouldn't crash; the orchestrator handles
    // surfacing the right reason.
    expect(checkNoForbiddenMacros(`<unclosed`)).toEqual({ ok: true });
  });
});

// ────────────────────────────────────────────────────────────────────
// findForbiddenTagName — internal walker, direct tests
// ────────────────────────────────────────────────────────────────────

describe("findForbiddenTagName", () => {
  it("returns null for null/undefined/primitive inputs (safety)", () => {
    expect(findForbiddenTagName(null)).toBeNull();
    expect(findForbiddenTagName(undefined)).toBeNull();
    expect(findForbiddenTagName("a string")).toBeNull();
    expect(findForbiddenTagName(42)).toBeNull();
  });

  it("returns null for an empty object", () => {
    expect(findForbiddenTagName({})).toBeNull();
  });

  it("returns the offending key when an ac: tag appears", () => {
    expect(findForbiddenTagName({ "ac:macro": {} })).toBe("ac:macro");
  });

  it("descends into arrays of children", () => {
    const tree = [{ p: "text" }, { "ac:macro": {} }];
    expect(findForbiddenTagName(tree)).toBe("ac:macro");
  });

  it("descends into nested objects to find a deeply-buried offender", () => {
    const tree = { p: { ul: { li: { "ri:page": {} } } } };
    expect(findForbiddenTagName(tree)).toBe("ri:page");
  });

  it("ignores fast-xml-parser meta-keys (#text, :@) when checking tag names", () => {
    // These keys are used by the parser for text content and attributes;
    // they're not user-emitted tag names. We must not flag them.
    expect(findForbiddenTagName({ "#text": "hi" })).toBeNull();
    expect(findForbiddenTagName({ ":@": { "@_class": "x" }, p: "x" })).toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────
// validateDraftBody — the composed orchestrator
// ────────────────────────────────────────────────────────────────────

describe("validateDraftBody", () => {
  it("happy path: well-formed, in-cap, no macros → ok=true", () => {
    const xhtml = `<h2>Endpoints</h2><p>List endpoint: <code>GET /items</code></p>`;
    expect(validateDraftBody(xhtml)).toEqual({ ok: true });
  });

  it("checks byte-size FIRST (rejects oversized input without parsing)", () => {
    const xhtml = REPEAT("x", MAX_DRAFT_BODY_BYTES + 1);
    const result = validateDraftBody(xhtml);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("oversized");
  });

  it("checks well-formedness BEFORE macro-walk (so malformed XHTML never returns macro-bearing)", () => {
    // A malformed body that ALSO contains an ac: tag should surface
    // 'malformed-xhtml' first — well-formedness is the more fundamental
    // problem, and we shouldn't traverse a broken tree.
    const xhtml = `<ac:macro><p>unclosed`;
    const result = validateDraftBody(xhtml);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("malformed-xhtml");
  });

  it("returns macro-bearing when XHTML is well-formed but contains <ac:>", () => {
    const xhtml = `<p>fine</p><ac:macro><p>nope</p></ac:macro>`;
    const result = validateDraftBody(xhtml);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("macro-bearing");
  });
});

// ────────────────────────────────────────────────────────────────────
// PROPOSAL_DRAFT_SYSTEM_PROMPT — contract surface
// ────────────────────────────────────────────────────────────────────

describe("PROPOSAL_DRAFT_SYSTEM_PROMPT", () => {
  // We don't test the LLM's behaviour, but we DO pin invariants in the
  // prompt text. After Win #14 the prompt asks for JSON patches, so the
  // invariants shifted: schema shape, uniqueness, ordering, macro
  // protection, strict XHTML inside `with` strings, sources traceability.

  it("Win #14 — instructs the model to return a SINGLE JSON object (no prose / no markdown fences)", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/SINGLE JSON object/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/No prose, no markdown fences/);
  });

  it("Win #14 — documents the patches[] + sources{} schema", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/"patches":/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/"sources":/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/"op": "replace"/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/"find":/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/"with":/);
  });

  it("Win #14 — UNIQUENESS rule: each `find` must appear exactly once", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/UNIQUENESS/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/EXACTLY ONCE/);
  });

  it("Win #14 — ORDER MATTERS rule: patches apply sequentially", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/ORDER MATTERS/);
  });

  it("forbids <ac:*> and <ri:*> tags in patch content", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/<ac:\*>/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/<ri:\*>/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/[Nn]ever emit/);
  });

  it("forbids touching macro sentinels (ANTATLAS-MACRO comments)", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/ANTATLAS-MACRO/);
  });

  it("requires sources to reference only input ids (the traceability invariant)", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/MUST match an id from evidence_events/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/Inventing an id/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/critical failure/);
  });

  it("permits abstain via empty patches array", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/"patches": \[\]/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/ABSTAIN/);
  });

  // T2 (Post-F3 follow-up) — pin the strict-XHTML guidance for patch `with`
  // strings. The post-apply body must still parse as XHTML; Claude must
  // not regress to HTML5 conventions inside replacement content.
  it("T2 — pins the STRICT XHTML guidance for patch content", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/STRICT XHTML/);
  });

  it("T2 — pins the explicit <br/> guidance (most-likely Claude regression)", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/<br\/>/);
  });
});

// ────────────────────────────────────────────────────────────────────
// InMemoryTokenLedger
// ────────────────────────────────────────────────────────────────────

describe("InMemoryTokenLedger", () => {
  let ledger: InMemoryTokenLedger;

  beforeEach(() => {
    ledger = new InMemoryTokenLedger();
  });

  it("starts with zero usage for any org", async () => {
    const total = await ledger.totalInWindow("org-1", 60 * 60 * 1000);
    expect(total).toBe(0);
  });

  it("records and sums a single entry", async () => {
    await ledger.recordUsage("org-1", 500);
    const total = await ledger.totalInWindow("org-1", 60 * 60 * 1000);
    expect(total).toBe(500);
  });

  it("sums multiple entries within the window", async () => {
    await ledger.recordUsage("org-1", 100);
    await ledger.recordUsage("org-1", 250);
    await ledger.recordUsage("org-1", 800);
    const total = await ledger.totalInWindow("org-1", 60 * 60 * 1000);
    expect(total).toBe(1150);
  });

  it("excludes entries older than the window cutoff", async () => {
    const now = new Date("2026-05-13T12:00:00Z");
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000 - 1);  // 1ms past the window
    const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000);

    await ledger.recordUsage("org-1", 999, oneHourAgo);   // outside window
    await ledger.recordUsage("org-1", 100, fiveMinAgo);   // inside window
    await ledger.recordUsage("org-1", 50, now);           // inside window

    const total = await ledger.totalInWindow("org-1", 60 * 60 * 1000, now);
    expect(total).toBe(150);
  });

  it("isolates orgs — usage by one does not leak to another", async () => {
    await ledger.recordUsage("org-1", 500);
    await ledger.recordUsage("org-2", 700);
    expect(await ledger.totalInWindow("org-1", 60 * 60 * 1000)).toBe(500);
    expect(await ledger.totalInWindow("org-2", 60 * 60 * 1000)).toBe(700);
  });

  it("prune drops entries older than the cutoff", async () => {
    const now = new Date("2026-05-13T12:00:00Z");
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    const tenMinAgo = new Date(now.getTime() - 10 * 60 * 1000);

    await ledger.recordUsage("org-1", 999, twoHoursAgo);
    await ledger.recordUsage("org-1", 100, tenMinAgo);

    ledger.prune(new Date(now.getTime() - 60 * 60 * 1000));  // cutoff = 1h ago

    const total = await ledger.totalInWindow("org-1", 60 * 60 * 1000, now);
    expect(total).toBe(100);   // older entry pruned, newer kept
  });

  it("clearAll wipes everything (test isolation helper)", async () => {
    await ledger.recordUsage("org-1", 500);
    await ledger.recordUsage("org-2", 700);
    ledger.clearAll();
    expect(await ledger.totalInWindow("org-1", 60 * 60 * 1000)).toBe(0);
    expect(await ledger.totalInWindow("org-2", 60 * 60 * 1000)).toBe(0);
  });
});

// ──────────────────────────────────────────────────────────────────────
// L2 — extract / reinject macro sentinels
// ──────────────────────────────────────────────────────────────────────

describe("extractMacros (L2)", () => {
  it("returns the body unchanged when there are no macros", () => {
    const body = "<h2>Title</h2><p>just prose</p>";
    const result = extractMacros(body);
    expect(result.sanitized).toBe(body);
    expect(result.macros).toEqual([]);
  });

  it("replaces a paired <ac:structured-macro> with a sentinel", () => {
    const body = '<p>before</p><ac:structured-macro ac:name="info"><ac:rich-text-body><p>note</p></ac:rich-text-body></ac:structured-macro><p>after</p>';
    const result = extractMacros(body);
    expect(result.macros).toHaveLength(1);
    expect(result.sanitized).toBe(
      `<p>before</p>${MACRO_SENTINEL_PREFIX}0${MACRO_SENTINEL_SUFFIX}<p>after</p>`,
    );
    expect(result.macros[0]!.original).toContain("ac:structured-macro");
  });

  it("replaces a self-closing <ri:url />", () => {
    const body = '<p>see <ri:url ri:value="https://x.com" /> please</p>';
    const result = extractMacros(body);
    expect(result.macros).toHaveLength(1);
    expect(result.sanitized).toBe(
      `<p>see ${MACRO_SENTINEL_PREFIX}0${MACRO_SENTINEL_SUFFIX} please</p>`,
    );
    expect(result.macros[0]!.original).toBe('<ri:url ri:value="https://x.com" />');
  });

  it("handles multiple macros in order (numbered 0, 1, 2)", () => {
    const body = '<p>a</p><ac:structured-macro ac:name="info"></ac:structured-macro><p>b</p><ri:url ri:value="x" /><p>c</p>';
    const result = extractMacros(body);
    expect(result.macros).toHaveLength(2);
    expect(result.sanitized).toBe(
      `<p>a</p>${MACRO_SENTINEL_PREFIX}0${MACRO_SENTINEL_SUFFIX}<p>b</p>${MACRO_SENTINEL_PREFIX}1${MACRO_SENTINEL_SUFFIX}<p>c</p>`,
    );
  });

  // L2 trust verify — round-trip preserves the original macros byte-for-byte.
  // If extractMacros + reinjectMacros doesn't round-trip on real input, we
  // can't claim "we preserve macros."
  it("L2 round-trip — reinjectMacros(extractMacros(x).sanitized, .macros) === x", () => {
    const inputs = [
      "<p>plain</p>",
      '<p>before</p><ac:structured-macro ac:name="info"><ac:rich-text-body><p>note</p></ac:rich-text-body></ac:structured-macro><p>after</p>',
      '<p>see <ri:url ri:value="https://x.com" /></p>',
      '<ac:structured-macro ac:name="status"/>',
      '<p>a</p><ac:structured-macro ac:name="info"></ac:structured-macro><p>b</p><ri:url ri:value="x" /><p>c</p>',
    ];
    for (const input of inputs) {
      const { sanitized, macros } = extractMacros(input);
      const round = reinjectMacros(sanitized, macros);
      expect(round, `round-trip failed for: ${input.slice(0, 80)}`).toBe(input);
    }
  });
});

describe("reinjectMacros (L2)", () => {
  it("is a no-op when there are no sentinels and no macros", () => {
    expect(reinjectMacros("<p>just prose</p>", [])).toBe("<p>just prose</p>");
  });

  it("throws SentinelMismatchError on unknown sentinel id (Claude hallucinated)", () => {
    expect(() =>
      reinjectMacros(
        `<p>x ${MACRO_SENTINEL_PREFIX}99${MACRO_SENTINEL_SUFFIX} y</p>`,
        [{ sentinel: `${MACRO_SENTINEL_PREFIX}0${MACRO_SENTINEL_SUFFIX}`, original: "<ac:foo/>" }],
      ),
    ).toThrow(SentinelMismatchError);
  });

  it("throws SentinelMismatchError when a sentinel appears more than once", () => {
    const dup = `<p>${MACRO_SENTINEL_PREFIX}0${MACRO_SENTINEL_SUFFIX}</p><p>${MACRO_SENTINEL_PREFIX}0${MACRO_SENTINEL_SUFFIX}</p>`;
    expect(() =>
      reinjectMacros(dup, [
        { sentinel: `${MACRO_SENTINEL_PREFIX}0${MACRO_SENTINEL_SUFFIX}`, original: "<ac:x/>" },
      ]),
    ).toThrow(SentinelMismatchError);
  });

  it("throws SentinelMismatchError when an input sentinel is missing from output (Claude dropped it)", () => {
    expect(() =>
      reinjectMacros("<p>just prose</p>", [
        { sentinel: `${MACRO_SENTINEL_PREFIX}0${MACRO_SENTINEL_SUFFIX}`, original: "<ac:x/>" },
      ]),
    ).toThrow(SentinelMismatchError);
  });

  it("lists ALL missing sentinels in the error message", () => {
    try {
      reinjectMacros(`<p>${MACRO_SENTINEL_PREFIX}0${MACRO_SENTINEL_SUFFIX}</p>`, [
        { sentinel: `${MACRO_SENTINEL_PREFIX}0${MACRO_SENTINEL_SUFFIX}`, original: "<ac:a/>" },
        { sentinel: `${MACRO_SENTINEL_PREFIX}1${MACRO_SENTINEL_SUFFIX}`, original: "<ac:b/>" },
        { sentinel: `${MACRO_SENTINEL_PREFIX}2${MACRO_SENTINEL_SUFFIX}`, original: "<ac:c/>" },
      ]);
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(SentinelMismatchError);
      const msg = (err as Error).message;
      expect(msg).toContain("2 sentinel(s) missing");
      expect(msg).toContain(`${MACRO_SENTINEL_PREFIX}1${MACRO_SENTINEL_SUFFIX}`);
      expect(msg).toContain(`${MACRO_SENTINEL_PREFIX}2${MACRO_SENTINEL_SUFFIX}`);
    }
  });
});

// T1 (Post-F3 follow-up) — sliceAroundError is the helper backing the
// drafter's validator-fail diagnostic log. It must (a) deterministically
// return a bounded slice (~2 * SLICE_AROUND_ERROR_RADIUS chars), (b) center
// on the parser's reported position when one is available, (c) degrade
// gracefully when the position can't be parsed, and (d) never throw.
describe("sliceAroundError (T1)", () => {
  it("returns empty string for empty input", () => {
    expect(sliceAroundError("", "line 4 column 950")).toBe("");
  });

  it("returns the whole input when shorter than the window", () => {
    const raw = "short body";
    expect(sliceAroundError(raw, undefined)).toBe(raw);
  });

  it("falls back to the first 2*RADIUS chars when detail has no position", () => {
    const raw = "x".repeat(2000);
    const slice = sliceAroundError(raw, "totally opaque parser message");
    expect(slice).toHaveLength(SLICE_AROUND_ERROR_RADIUS * 2);
    expect(slice).toBe(raw.slice(0, SLICE_AROUND_ERROR_RADIUS * 2));
  });

  it("falls back to the first 2*RADIUS chars when detail is undefined", () => {
    const raw = "x".repeat(2000);
    const slice = sliceAroundError(raw, undefined);
    expect(slice).toHaveLength(SLICE_AROUND_ERROR_RADIUS * 2);
  });

  it("parses 'line N column M' form and centers the window on that offset", () => {
    // Build content with 4 lines; line 4 has a marker we'll target.
    const line1 = "first line\n";
    const line2 = "second line\n";
    const line3 = "third line\n";
    const prefix = line1 + line2 + line3;
    const line4Padding = "z".repeat(300);
    const marker = "MARKER";
    const line4Trail = "y".repeat(300);
    const raw = prefix + line4Padding + marker + line4Trail;
    const markerCol = line4Padding.length + 1; // 1-indexed col of M
    const detail = `boolean attribute 'foo' is not allowed.:4:${markerCol}`;
    const slice = sliceAroundError(raw, detail);
    expect(slice).toContain(marker);
    expect(slice.length).toBeLessThanOrEqual(SLICE_AROUND_ERROR_RADIUS * 2);
  });

  it("parses 'N:M' compact form (matches our validator's actual format)", () => {
    const raw = "line1\nline2\nline3\n" + "padding-".repeat(50) + "BANG" + "z".repeat(200);
    const detail = "boolean attribute 'data-table</antatlas-root' is not allowed.:4:401";
    const slice = sliceAroundError(raw, detail);
    expect(slice).toContain("BANG");
  });

  it("clamps gracefully when reported position is past end of input", () => {
    const raw = "short";
    const slice = sliceAroundError(raw, "line 99 column 9999");
    // Should not throw; should return something derived from raw
    expect(slice).toBe("short");
  });

  it("ignores non-numeric position groups", () => {
    const raw = "x".repeat(2000);
    const slice = sliceAroundError(raw, "line abc column xyz");
    expect(slice).toHaveLength(SLICE_AROUND_ERROR_RADIUS * 2);
  });

  it("falls back gracefully when parserDetail is the literal null (not just undefined)", () => {
    // The drafter passes `bodyValidation.detail` which is typed as
    // `string | undefined` — but a future caller might pass `null`. Pin
    // the contract so a null doesn't slip past the regex check.
    const raw = "x".repeat(2000);
    // @ts-expect-error — exercising runtime null path
    const slice = sliceAroundError(raw, null);
    expect(slice).toHaveLength(SLICE_AROUND_ERROR_RADIUS * 2);
  });

  it("handles multibyte chars without throwing (JS string slicing is code-unit, not byte)", () => {
    // Confluence pages can contain emoji / non-ASCII. The helper must
    // not throw on multibyte input; we don't promise byte-accurate
    // windowing, just that the slice is well-formed and bounded.
    const prefix = "first line\n".repeat(3);
    const emoji = "🎉".repeat(100); // 100 grapheme clusters, each = 2 code units
    const raw = prefix + emoji + "tail";
    const slice = sliceAroundError(raw, "line 4 column 50");
    expect(typeof slice).toBe("string");
    expect(slice.length).toBeLessThanOrEqual(SLICE_AROUND_ERROR_RADIUS * 2);
    expect(slice.length).toBeGreaterThan(0);
  });
});

// ────────────────────────────────────────────────────────────────────
// computeMaxOutputTokens — replaces the hardcoded max_tokens=2000 cliff
// ────────────────────────────────────────────────────────────────────

describe("computeMaxOutputTokens", () => {
  it("covers a 100KB body (the current MAX_DRAFT_BODY_BYTES cap) with headroom", () => {
    // 100_000 / 3 = 33_334 (ceil)  → + 1024 headroom = 34_358
    // Well inside Claude Sonnet 4's 64K output ceiling.
    expect(computeMaxOutputTokens(MAX_DRAFT_BODY_BYTES)).toBe(34_358);
  });

  it("scales linearly with the byte cap (per-org override path)", () => {
    // 50KB → 50_000/3 = 16_667 (ceil) + 1024 = 17_691
    expect(computeMaxOutputTokens(50_000)).toBe(17_691);
    // 200KB hypothetical raise → 200_000/3 = 66_667 (ceil) + 1024 = 67_691
    // (note: 67_691 > 64K Sonnet ceiling; if the cap rises we revisit the
    // model or pass the beta extended-output header — this test pins the
    // formula, not the model's runtime ceiling)
    expect(computeMaxOutputTokens(200_000)).toBe(67_691);
  });

  it("always exceeds the no-truncation threshold (bytes/3) so output of size N bytes fits", () => {
    for (const bytes of [10_000, 25_000, 50_000, 75_000, 100_000]) {
      const tokens = computeMaxOutputTokens(bytes);
      // Conservative inverse: tokens × 3 chars ≥ bytes
      expect(tokens * OUTPUT_BYTES_PER_TOKEN_ESTIMATE).toBeGreaterThanOrEqual(bytes);
      // …with headroom for the Sources footer + small expansions.
      expect(tokens - Math.ceil(bytes / OUTPUT_BYTES_PER_TOKEN_ESTIMATE)).toBe(OUTPUT_TOKEN_HEADROOM);
    }
  });

  it("is materially larger than the pre-fix hardcoded 2000 cliff for the body sizes where the bug actually bit", () => {
    // The bug: callClaude hardcoded max_tokens=2000. A 6KB+ body output
    // truncated mid-attribute at ~2000 tokens (≈6000 chars). The fix must
    // produce a cap materially larger for every body size at or above the
    // truncation cliff so this regression cannot recur silently.
    expect(computeMaxOutputTokens(6_000)).toBeGreaterThan(2_000);
    expect(computeMaxOutputTokens(10_000)).toBeGreaterThan(2_000);
    expect(computeMaxOutputTokens(MAX_DRAFT_BODY_BYTES)).toBeGreaterThan(2_000 * 10);
  });

  it("exports the formula constants so callers can reason about adjustments", () => {
    expect(OUTPUT_BYTES_PER_TOKEN_ESTIMATE).toBe(3);
    expect(OUTPUT_TOKEN_HEADROOM).toBe(1024);
  });
});

// Win #16 — adaptive Sonnet ↔ Haiku routing predicate. Conservative AND-gate:
// ANY failing condition routes to Sonnet ("drafter"). All conditions safe →
// "drafter-fast" (Haiku 4.5).
describe("chooseDrafterRole — Win #16 adaptive routing", () => {
  // Helper: build a "safe-for-Haiku" feature set; tests override one field.
  function safeFeatures(over: Partial<Parameters<typeof chooseDrafterRole>[0]> = {}) {
    return {
      bodyBytes: 5_000,
      hasMacros: false,
      hasBreakingSignals: false,
      matchScore: 80,
      eventCount: 2,
      ...over,
    };
  }

  it("routes to drafter-fast when ALL conditions are safe (small body, no macros, no breaking, strong match, few events)", () => {
    expect(chooseDrafterRole(safeFeatures())).toBe("drafter-fast");
  });

  it("routes to drafter when bodyBytes >= threshold (10KB)", () => {
    expect(chooseDrafterRole(safeFeatures({ bodyBytes: DRAFTER_FAST_MAX_BODY_BYTES }))).toBe(
      "drafter",
    );
    expect(chooseDrafterRole(safeFeatures({ bodyBytes: DRAFTER_FAST_MAX_BODY_BYTES + 1 }))).toBe(
      "drafter",
    );
  });

  it("routes to drafter when the body contains Confluence macros", () => {
    expect(chooseDrafterRole(safeFeatures({ hasMacros: true }))).toBe("drafter");
  });

  it("routes to drafter when there are breaking spec signals", () => {
    expect(chooseDrafterRole(safeFeatures({ hasBreakingSignals: true }))).toBe("drafter");
  });

  it("routes to drafter when matchScore is below the threshold (70)", () => {
    expect(
      chooseDrafterRole(safeFeatures({ matchScore: DRAFTER_FAST_MIN_MATCH_SCORE - 1 })),
    ).toBe("drafter");
    expect(chooseDrafterRole(safeFeatures({ matchScore: null }))).toBe("drafter");
  });

  it("routes to drafter when eventCount exceeds the threshold (5)", () => {
    expect(
      chooseDrafterRole(safeFeatures({ eventCount: DRAFTER_FAST_MAX_EVENTS + 1 })),
    ).toBe("drafter");
  });

  it("boundary: matchScore exactly at threshold (70) still routes fast", () => {
    expect(
      chooseDrafterRole(safeFeatures({ matchScore: DRAFTER_FAST_MIN_MATCH_SCORE })),
    ).toBe("drafter-fast");
  });

  it("boundary: eventCount exactly at threshold (5) still routes fast", () => {
    expect(
      chooseDrafterRole(safeFeatures({ eventCount: DRAFTER_FAST_MAX_EVENTS })),
    ).toBe("drafter-fast");
  });
});

// Win #14 — content-anchored JSON patch document parser.
describe("parsePatchOutput — Win #14 JSON patch parser", () => {
  it("parses a valid patch document with one replace patch", () => {
    const raw = JSON.stringify({
      patches: [{ op: "replace", find: "<p>old</p>", with: "<p>new</p>" }],
      sources: { events: ["evt-1"], signals: ["sig-1"] },
    });
    const doc = parsePatchOutput(raw);
    expect(doc.patches).toHaveLength(1);
    expect(doc.patches[0]).toEqual({ op: "replace", find: "<p>old</p>", with: "<p>new</p>" });
    expect(doc.sources.events).toEqual(["evt-1"]);
    expect(doc.sources.signals).toEqual(["sig-1"]);
  });

  it("parses an empty-edit document (no patches, empty sources)", () => {
    const raw = JSON.stringify({
      patches: [],
      sources: { events: [], signals: [] },
    });
    const doc = parsePatchOutput(raw);
    expect(doc.patches).toEqual([]);
    expect(doc.sources.events).toEqual([]);
  });

  it("throws on malformed JSON", () => {
    expect(() => parsePatchOutput("not json at all")).toThrow(/JSON parse failed/);
  });

  // Win #14 follow-up — Claude often wraps JSON output in ```json ... ```
  // despite the prompt's "no markdown fences" instruction. Parser strips
  // balanced fences as a defensive cleanup.
  it("parses JSON wrapped in ```json ... ``` markdown fences (real Claude regression)", () => {
    const inner = JSON.stringify({
      patches: [{ op: "replace", find: "<p>x</p>", with: "<p>y</p>" }],
      sources: { events: ["e1"], signals: [] },
    });
    const fenced = "```json\n" + inner + "\n```";
    const doc = parsePatchOutput(fenced);
    expect(doc.patches).toHaveLength(1);
    expect(doc.patches[0]!.find).toBe("<p>x</p>");
  });

  it("parses JSON wrapped in plain ``` ... ``` fences too", () => {
    const inner = JSON.stringify({ patches: [], sources: { events: [], signals: [] } });
    const fenced = "```\n" + inner + "\n```";
    const doc = parsePatchOutput(fenced);
    expect(doc.patches).toEqual([]);
  });

  it("tolerates fenced output with a prose preamble (extracts content between fences)", () => {
    const inner = JSON.stringify({ patches: [], sources: { events: [], signals: [] } });
    const withPreamble = "Here is the result:\n```json\n" + inner + "\n```";
    // New permissive strip extracts content between the first fence pair,
    // regardless of surrounding prose. Real Claude regression mode.
    const doc = parsePatchOutput(withPreamble);
    expect(doc.patches).toEqual([]);
  });

  it("tolerates fenced output without trailing newline before the closing fence", () => {
    const inner = JSON.stringify({ patches: [], sources: { events: [], signals: [] } });
    // No \n between } and ``` — observed in production.
    const compact = "```json\n" + inner + "```";
    const doc = parsePatchOutput(compact);
    expect(doc.patches).toEqual([]);
  });

  it("stripMarkdownFences is idempotent on already-clean output", () => {
    const clean = '{"patches":[],"sources":{"events":[],"signals":[]}}';
    expect(stripMarkdownFences(clean)).toBe(clean);
  });

  it("throws when the top-level is not an object (e.g. an array)", () => {
    expect(() => parsePatchOutput(JSON.stringify([1, 2, 3]))).toThrow(/must be a JSON object/);
  });

  it("throws when `patches` field is missing", () => {
    expect(() => parsePatchOutput(JSON.stringify({ sources: { events: [], signals: [] } }))).toThrow(
      /patches.*must be an array/,
    );
  });

  it("throws when `sources` field is missing", () => {
    expect(() => parsePatchOutput(JSON.stringify({ patches: [] }))).toThrow(
      /sources.*must be an object/,
    );
  });

  it("throws when a patch.op is not 'replace'", () => {
    const raw = JSON.stringify({
      patches: [{ op: "insert", find: "x", with: "y" }],
      sources: { events: [], signals: [] },
    });
    expect(() => parsePatchOutput(raw)).toThrow(/op must be "replace"/);
  });

  it("throws when a patch.find is empty", () => {
    const raw = JSON.stringify({
      patches: [{ op: "replace", find: "", with: "y" }],
      sources: { events: [], signals: [] },
    });
    expect(() => parsePatchOutput(raw)).toThrow(/find must be non-empty/);
  });
});

// Win #14 — content-anchored find/replace patch applier.
describe("applyPatches — Win #14 sequential find/replace", () => {
  it("applies a single replace patch when find matches uniquely", () => {
    const result = applyPatches("hello world", [
      { op: "replace", find: "world", with: "patches" },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.body).toBe("hello patches");
  });

  it("applies multiple patches in order; patch N sees the result of patches 0..N-1", () => {
    const result = applyPatches("alpha beta gamma", [
      { op: "replace", find: "alpha", with: "ALPHA" },
      { op: "replace", find: "ALPHA beta", with: "<<one two>>" },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.body).toBe("<<one two>> gamma");
  });

  it("returns find-not-found with index when a patch.find isn't in the body", () => {
    const result = applyPatches("hello world", [
      { op: "replace", find: "missing", with: "x" },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("find-not-found");
      expect(result.patchIndex).toBe(0);
    }
  });

  it("returns find-ambiguous when a patch.find matches more than once", () => {
    const result = applyPatches("foo bar foo", [
      { op: "replace", find: "foo", with: "X" },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("find-ambiguous");
      expect(result.patchIndex).toBe(0);
    }
  });

  it("treats empty `with` as deletion", () => {
    const result = applyPatches("<p>a</p><p>delete me</p><p>b</p>", [
      { op: "replace", find: "<p>delete me</p>", with: "" },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.body).toBe("<p>a</p><p>b</p>");
  });

  it("applies zero patches as no-op (returns body unchanged)", () => {
    const result = applyPatches("unchanged", []);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.body).toBe("unchanged");
  });

  it("reports the failing patch's index when patch[1] fails after patch[0] succeeded", () => {
    const result = applyPatches("hello world goodbye world", [
      // patch 0: find "hello world" — unique, applies, body becomes "X goodbye world"
      { op: "replace", find: "hello world", with: "X" },
      // patch 1: find "world" — now unique (only in "goodbye world"), applies, body becomes "X goodbye X2"
      // wait — we want this to fail. Let me set up so patch 1 fails:
      // After patch 0, body = "X goodbye world". Now patch 1 finds "X X X" — not present.
      { op: "replace", find: "X X X", with: "y" },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.patchIndex).toBe(1);
      expect(result.reason).toBe("find-not-found");
    }
  });
});

// Win #14c — AST-based auto-repair of HTML5 regressions in Claude output.
describe("autoRepairXhtml — Win #14c bounded auto-repair", () => {
  it("returns clean body unchanged with empty repairs[]", () => {
    const clean = "<table><tr><td>x</td></tr></table>";
    const result = autoRepairXhtml(clean);
    expect(result.repaired).toBe(clean);
    expect(result.repairs).toEqual([]);
  });

  it("repairs `<td>cell A<td>cell B</tr>` → inserts the missing </td>s", () => {
    const broken = "<table><tr><td>cell A<td>cell B</tr></table>";
    const result = autoRepairXhtml(broken);
    expect(result.repaired).toContain("<td>cell A</td>");
    expect(result.repaired).toContain("<td>cell B</td>");
    const tdRepair = result.repairs.find((r) => r.pattern === "td-unclosed");
    expect(tdRepair).toBeDefined();
    expect(tdRepair!.count).toBeGreaterThanOrEqual(1);
  });

  it("repairs `<ul><li>one<li>two</ul>` → inserts the missing </li>s", () => {
    const broken = "<ul><li>one<li>two</ul>";
    const result = autoRepairXhtml(broken);
    expect(result.repaired).toContain("<li>one</li>");
    expect(result.repaired).toContain("<li>two</li>");
    const liRepair = result.repairs.find((r) => r.pattern === "li-unclosed");
    expect(liRepair).toBeDefined();
  });

  it("is idempotent (running twice on repaired body yields no additional repairs)", () => {
    const broken = "<ul><li>a<li>b</ul>";
    const first = autoRepairXhtml(broken);
    const second = autoRepairXhtml(first.repaired);
    expect(second.repairs).toEqual([]);
    expect(second.repaired).toBe(first.repaired);
  });

  it("bails out (no repair) on patterns NOT in the bounded set", () => {
    // `<p>` not closed before `<h2>` — not a known repair pattern.
    const broken = "<p>unfinished<h2>heading</h2>";
    const result = autoRepairXhtml(broken);
    // No repair attempted; body returned as-is.
    expect(result.repairs).toEqual([]);
    expect(result.repaired).toBe(broken);
  });
});

// Win #14d — child-relationship structural validity check.
describe("assertStructuralConstraints — Win #14d structural validity", () => {
  it("returns no violations for `<table><tr><td>x</td></tr></table>`", () => {
    expect(assertStructuralConstraints("<table><tr><td>x</td></tr></table>")).toEqual([]);
  });

  it("flags `<table><td>x</td></table>` — td not inside tr", () => {
    const violations = assertStructuralConstraints("<table><td>x</td></table>");
    expect(violations).toHaveLength(1);
    expect(violations[0]!.tag).toBe("td");
    expect(violations[0]!.actualParent).toBe("table");
    expect(violations[0]!.expectedParents).toContain("tr");
  });

  it("returns no violations for `<ul><li>x</li></ul>`", () => {
    expect(assertStructuralConstraints("<ul><li>x</li></ul>")).toEqual([]);
  });

  it("flags `<p><li>x</li></p>` — li outside ul/ol", () => {
    const violations = assertStructuralConstraints("<p><li>x</li></p>");
    expect(violations).toHaveLength(1);
    expect(violations[0]!.tag).toBe("li");
    expect(violations[0]!.actualParent).toBe("p");
  });

  it("accepts <tr> inside <tbody> (Confluence renderer inserts tbody around tr)", () => {
    expect(
      assertStructuralConstraints("<table><tbody><tr><td>x</td></tr></tbody></table>"),
    ).toEqual([]);
  });

  it("accepts <tr> inside <thead> too", () => {
    expect(
      assertStructuralConstraints("<table><thead><tr><th>h</th></tr></thead></table>"),
    ).toEqual([]);
  });

  it("flags <td> at the document root (no <tr> ancestor) — caught even on partially-parseable input", () => {
    // fast-xml-parser is lenient enough to parse "<td>x</td>" at root;
    // structural check correctly catches that it's not inside <tr>.
    const violations = assertStructuralConstraints("<td>x</td>");
    expect(violations.length).toBeGreaterThanOrEqual(1);
    expect(violations[0]!.tag).toBe("td");
  });
});

// Internal helpers used by autoRepairXhtml — exposed for direct unit coverage.
describe("offsetFromLineCol", () => {
  it("returns 0 for line=1, col=1", () => {
    expect(offsetFromLineCol("abc\ndef", 1, 1)).toBe(0);
  });
  it("maps line=2, col=1 to first char of second line", () => {
    expect(offsetFromLineCol("abc\ndef", 2, 1)).toBe(4);
  });
  it("clamps overshoot to string length", () => {
    expect(offsetFromLineCol("abc", 5, 5)).toBe(3);
  });
});

describe("parseExpectClosingTagError", () => {
  it("parses the real fast-xml-parser error format with both opening and error positions", () => {
    const msg = "Expected closing tag 'td' (opened in line 4, col 14668) instead of closing tag 'tr'.:4:14902";
    const parsed = parseExpectClosingTagError(msg);
    expect(parsed).toEqual({
      expectedTag: "td",
      foundTag: "tr",
      openingLine: 4,
      openingCol: 14668,
      errorLine: 4,
      errorCol: 14902,
    });
  });
  it("returns null on unrelated errors", () => {
    expect(parseExpectClosingTagError("unexpected EOF at line 7")).toBeNull();
  });
});
