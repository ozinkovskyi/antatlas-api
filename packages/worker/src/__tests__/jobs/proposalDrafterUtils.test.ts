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
  // prompt text. A regression that drops the macro ban or the Sources
  // contract would be caught here at lint-time.

  it("explicitly forbids <ac:*> and <ri:*> tags", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/NEVER emit <ac:\*>/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/<ri:\*>/);
  });

  it("requires the Sources footer in the exact verifiable format", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(
      /Sources: events=\[<comma-separated event-ids>\], signals=\[<comma-separated signal-ids>\]/,
    );
  });

  it("requires the model to use ONLY ids from the input (the traceability invariant)", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/only ids from the inputs/i);
    // "Inventing an id is a critical failure" — the words can be separated
    // by a newline in the source prompt; match both halves independently.
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/Inventing an id/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/critical failure/);
  });

  it("instructs the model to preserve unchanged sections (not gratuitous rewrites)", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/PRESERVE every section/);
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/[Dd]o NOT rewrite paragraphs gratuitously/);
  });

  it("permits the model to abstain by returning the body unchanged with empty Sources", () => {
    expect(PROPOSAL_DRAFT_SYSTEM_PROMPT).toMatch(/Sources: events=\[\], signals=\[\]/);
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
