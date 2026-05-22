// F3 (A2) — pure utilities composed by the drafter pipeline (B1).
//
// All functions exported here are pure or near-pure (the in-memory ledger
// has state but no I/O). B1 will orchestrate them; B3 will wire a backed
// `TokenLedger` implementation. Splitting these out lets every reject
// path get a unit test at <1ms each — `validateDraftBody` alone has 6
// distinct outcomes.
//
// SOLID notes:
//  • Single Responsibility: `validateDraftBody` composes three narrow
//    checks; each check is also exported so callers can test the building
//    blocks directly.
//  • Open/Closed: `ValidationOutcome` is a tagged union; adding a new
//    reject reason is additive and callers exhaustive-switch on it.
//  • Dependency Inversion: `TokenLedger` is an interface; A2 ships only
//    the in-memory implementation. B3 provides the production-backed one.

import { XMLParser } from "fast-xml-parser";

// ────────────────────────────────────────────────────────────────────
// Constants — single source of truth, referenced everywhere
// ────────────────────────────────────────────────────────────────────

/**
 * Maximum byte length of a persisted `DocUpdateProposal.draftBody`.
 *
 * Hard limit enforced at the writer; the drafter ABSTAINS (returns
 * `draftError: "oversized"`) rather than truncating. Truncation at this
 * scale would silently produce broken pages — see system-design memo §6
 * for the abstain-over-truncate rationale.
 *
 * Raised from 50KB → 100KB on 2026-05-13 after we hit it on a legitimate
 * 54KB Confluence page (cc_api — Technical Documentation). Claude Sonnet
 * 4.6's 200K-token context window is well above this, so the trade-off
 * is reviewer-cognitive-load (a 100KB body is still skimmable in one
 * sitting) vs missed-coverage (under 50KB we skipped many real pages).
 *
 * Mirror: schemaForbiddenColumns.test.ts allow-list cites this cap.
 */
export const MAX_DRAFT_BODY_BYTES = 100_000;

/**
 * Tag-name prefixes the drafter is NEVER allowed to emit. If the LLM
 * produces output containing any of these (case-insensitive, after
 * normalisation by the XML parser), the drafter abstains. Stripping is
 * the wrong answer — it would vandalise the user's page macros.
 *
 *  • `ac:` — Confluence ADF/Storage macros (`<ac:structured-macro>` etc.)
 *  • `ri:` — Confluence resource identifiers (`<ri:url>`, `<ri:page>`)
 */
export const FORBIDDEN_TAG_PREFIXES = ["ac:", "ri:"] as const;

/**
 * Bytes-per-token estimate for sizing Claude's `max_tokens` cap.
 *
 * Claude's tokenizer averages closer to 4 chars/token for English/XHTML,
 * but XHTML can be slightly denser (short tags like `<p>` are individual
 * tokens). We deliberately under-estimate (3 chars/token) so the cap is
 * always comfortably larger than the body could possibly need.
 */
export const OUTPUT_BYTES_PER_TOKEN_ESTIMATE = 3;

/**
 * Headroom added to `Math.ceil(bytes / OUTPUT_BYTES_PER_TOKEN_ESTIMATE)`
 * to cover the trailing `Sources: events=[...], signals=[...]` line and
 * any small expansion the model might do when restructuring a paragraph.
 *
 * 1024 tokens ≈ 750 English words ≈ enough Sources footer for hundreds
 * of evidence ids. Generous and round.
 */
export const OUTPUT_TOKEN_HEADROOM = 1024;

/**
 * Compute the `max_tokens` value to pass to Claude for a drafter run.
 *
 * The abstain gate enforces input body ≤ `maxBodyBytes`. The drafter
 * prompt instructs Claude to edit minimum lines, so output size ≈ input
 * size. We size `max_tokens` so Claude can ALWAYS emit a full body that
 * the abstain gate just admitted — closing the cliff where Claude would
 * truncate mid-attribute and the validator would reject.
 *
 * For `MAX_DRAFT_BODY_BYTES = 100,000` → ~34,357 tokens, well below
 * Claude Sonnet 4's 64K output cap. For per-org overrides, the formula
 * scales automatically.
 */
export function computeMaxOutputTokens(maxBodyBytes: number): number {
  return Math.ceil(maxBodyBytes / OUTPUT_BYTES_PER_TOKEN_ESTIMATE) + OUTPUT_TOKEN_HEADROOM;
}

// ────────────────────────────────────────────────────────────────────
// Validation
// ────────────────────────────────────────────────────────────────────

export type ValidationFailureReason =
  | "oversized"
  | "malformed-xhtml"
  | "macro-bearing";

export type ValidationOutcome =
  | { ok: true }
  | { ok: false; reason: ValidationFailureReason; detail: string };

/**
 * Validate an LLM-drafted XHTML body before persistence.
 *
 * Runs three independent checks in cheap-first order:
 *   1. Byte cap (skip parsing on huge inputs — common reject path)
 *   2. XML well-formedness (catches truncation, unbalanced tags)
 *   3. No forbidden macro/resource tags anywhere in the parsed tree
 *
 * The caller (B1) strips the trailing `Sources: events=[...], signals=[...]`
 * line via `extractSourcesLine` from freshnessSummary.ts BEFORE calling
 * this validator. This function validates body XHTML only.
 */
export function validateDraftBody(xhtml: string): ValidationOutcome {
  const size = checkByteSize(xhtml);
  if (!size.ok) return size;
  const wellFormed = checkXhtmlWellFormed(xhtml);
  if (!wellFormed.ok) return wellFormed;
  const macroSafe = checkNoForbiddenMacros(xhtml);
  if (!macroSafe.ok) return macroSafe;
  return { ok: true };
}

/** Reject inputs exceeding `MAX_DRAFT_BODY_BYTES` (UTF-8 byte length). */
export function checkByteSize(xhtml: string): ValidationOutcome {
  const bytes = Buffer.byteLength(xhtml, "utf8");
  if (bytes <= MAX_DRAFT_BODY_BYTES) return { ok: true };
  return {
    ok: false,
    reason: "oversized",
    detail: `body is ${bytes} bytes; cap is ${MAX_DRAFT_BODY_BYTES}`,
  };
}

/**
 * Reject malformed XHTML (unbalanced tags, unterminated CDATA, etc.).
 * Wraps the fragment in a synthetic root so multiple top-level elements
 * parse cleanly. The wrapper never leaks out — it's just a parsing
 * scaffold.
 */
export function checkXhtmlWellFormed(xhtml: string): ValidationOutcome {
  const wrapped = `<antatlas-root>${xhtml}</antatlas-root>`;
  try {
    const parser = new XMLParser({
      ignoreAttributes: false,
      allowBooleanAttributes: true,
    });
    // Configure strict mode via the parser's own validator
    parser.parse(wrapped, true);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: "malformed-xhtml",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Reject any output containing `<ac:*>` or `<ri:*>` tags anywhere in
 * the parsed tree. Uses the XML parser (NOT regex) so whitespace-prefix
 * tricks, CDATA-hidden tags, and entity-encoded variants are handled
 * correctly:
 *   • `<ac:macro/>` — direct hit, rejected
 *   • CDATA-hidden `<![CDATA[<ac:macro/>]]>` — parsed as TEXT, ignored
 *   • Entity-encoded `&lt;ac:macro/&gt;` — parsed as TEXT, ignored
 *
 * The cases that look like macros but aren't actually parsed-as-tags
 * are safe to pass through, because Confluence's renderer also treats
 * them as text.
 */
export function checkNoForbiddenMacros(xhtml: string): ValidationOutcome {
  const wrapped = `<antatlas-root>${xhtml}</antatlas-root>`;
  let parsed: unknown;
  try {
    const parser = new XMLParser({
      ignoreAttributes: true,
      preserveOrder: true,
      parseTagValue: false,
    });
    parsed = parser.parse(wrapped);
  } catch {
    // checkXhtmlWellFormed runs before us in `validateDraftBody`; if the
    // caller hits this directly on malformed input, we say "no macros
    // detectable" — well-formedness is the right gate to surface first.
    return { ok: true };
  }

  const offending = findForbiddenTagName(parsed);
  if (offending !== null) {
    return {
      ok: false,
      reason: "macro-bearing",
      detail: `found forbidden tag <${offending}>; drafter must abstain rather than strip macros`,
    };
  }
  return { ok: true };
}

/** Walk a parsed XML tree (output of `fast-xml-parser`) and return the
 *  first tag name whose lower-cased form matches any FORBIDDEN_TAG_PREFIXES.
 *  Internal — exposed for direct unit-testing only. */
export function findForbiddenTagName(node: unknown): string | null {
  if (node === null || node === undefined) return null;
  if (typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findForbiddenTagName(child);
      if (found !== null) return found;
    }
    return null;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    // fast-xml-parser uses keys like ":@" for attributes and "#text" for
    // text content; tag names never start with `:` or `#`.
    if (key.startsWith("#") || key.startsWith(":")) {
      // Still recurse — children of these meta-keys could contain tags.
      const found = findForbiddenTagName(value);
      if (found !== null) return found;
      continue;
    }
    const normalised = key.toLowerCase().trim();
    for (const prefix of FORBIDDEN_TAG_PREFIXES) {
      if (normalised.startsWith(prefix)) return key;
    }
    const found = findForbiddenTagName(value);
    if (found !== null) return found;
  }
  return null;
}

// ────────────────────────────────────────────────────────────────────
// Token budget
// ────────────────────────────────────────────────────────────────────

/**
 * Tracks per-org Claude token usage in a rolling time window. B1 reads
 * `totalInWindow` before calling Claude; if `total + estimated > budget`
 * the drafter abstains with `draftError: "budget-exhausted"`. After a
 * successful call, B1 calls `recordUsage` with the actual consumed total.
 *
 * Two implementations:
 *   • `InMemoryTokenLedger` — ships in A2 for tests and single-worker
 *     dev. State lives in the process; lost on restart, not shared across
 *     workers. Acceptable for development.
 *   • Production implementation (Postgres- or Redis-backed) — ships in
 *     B3. Same interface; B1 depends on the interface, not the impl
 *     (Dependency Inversion).
 */
export interface TokenLedger {
  /** Record that `orgId` consumed `tokens` Claude tokens at `at` (defaults to now). */
  recordUsage(orgId: string, tokens: number, at?: Date): Promise<void>;
  /** Sum tokens consumed by `orgId` in the rolling window ending at `now`. */
  totalInWindow(orgId: string, windowMs: number, now?: Date): Promise<number>;
}

/**
 * In-memory `TokenLedger`. Single-process state. Acceptable for tests
 * and dev; B3 ships a production-grade backed implementation.
 */
export class InMemoryTokenLedger implements TokenLedger {
  private entries: Map<string, { tokens: number; at: number }[]> = new Map();

  async recordUsage(orgId: string, tokens: number, at: Date = new Date()): Promise<void> {
    const list = this.entries.get(orgId) ?? [];
    list.push({ tokens, at: at.getTime() });
    this.entries.set(orgId, list);
  }

  async totalInWindow(
    orgId: string,
    windowMs: number,
    now: Date = new Date(),
  ): Promise<number> {
    const list = this.entries.get(orgId) ?? [];
    const cutoff = now.getTime() - windowMs;
    let total = 0;
    for (const e of list) {
      if (e.at > cutoff) total += e.tokens;
    }
    return total;
  }

  /**
   * Drop entries older than the cutoff. Useful in long-running test
   * suites to keep memory bounded. Production-backed ledgers will rely
   * on the retention sweeper instead.
   */
  prune(cutoff: Date): void {
    const cutoffMs = cutoff.getTime();
    for (const [orgId, list] of this.entries) {
      const kept = list.filter((e) => e.at > cutoffMs);
      if (kept.length === 0) this.entries.delete(orgId);
      else this.entries.set(orgId, kept);
    }
  }

  /** Reset all entries — for test setUp/tearDown only. */
  clearAll(): void {
    this.entries.clear();
  }
}

// ────────────────────────────────────────────────────────────────────
// Re-exports — caller convenience
// ────────────────────────────────────────────────────────────────────

/**
 * Sources-footer validator + extractor from the freshness summary path (S2.2).
 * The drafter reuses the SAME functions so the contract is uniform across
 * both LLM surfaces: model MUST NOT cite an event/signal id outside what we
 * provided, and the Sources line is stripped before body validation.
 *
 * Re-exported here so the drafter has a single import surface.
 */
export {
  assertSourcesAreSubset,
  UnknownSourceIdError,
  extractSourcesLine,
  appendSourcesFooter,
  stripTrailingSourcesFooters,
} from "./freshnessSummary.js";

// ────────────────────────────────────────────────────────────────────
// L2 — Macro preservation via sentinel replacement
// ────────────────────────────────────────────────────────────────────
//
// The drafter abstains on macro-bearing pages by default (B1 trust
// contract — never strip user content). L2 unlocks those pages by
// replacing every `<ac:*>...</ac:*>` and `<ri:* />` block with an
// opaque sentinel comment BEFORE sending to Claude. Claude rewrites
// prose around the sentinels; we then re-inject the original macro
// blocks in place of each sentinel before persisting.
//
// Trust invariant: Claude MUST NOT remove, modify, or fabricate
// sentinels. If any sentinel doesn't appear exactly once in Claude's
// output, OR a sentinel referencing an unknown id appears, the
// drafter abstains with `macro-sentinel-mismatch`. The original page
// is unaffected — abstain-over-strip still holds.

export const MACRO_SENTINEL_PREFIX = "<!--ANTATLAS-MACRO-";
export const MACRO_SENTINEL_SUFFIX = "-->";

/** Matches `<!--ANTATLAS-MACRO-<digits>-->` in arbitrary text. */
const MACRO_SENTINEL_RE = /<!--ANTATLAS-MACRO-(\d+)-->/g;

/**
 * Matches a macro block in Confluence storage format:
 *   • paired:        <ac:structured-macro ...>...</ac:structured-macro>
 *   • self-closing:  <ri:url ri:value="..." />
 *   • nested macros (e.g. <ac:rich-text-body><ac:structured-macro/></ac:rich-text-body>)
 *     handled by greedy outermost match — see tests.
 *
 * The regex is intentionally tolerant: it doesn't validate the exact
 * Confluence schema, only the tag prefix and the open/close pairing.
 * Anything weirder than that is best left to abstain-on-validate.
 */
function findOutermostMacro(xhtml: string, from: number): { start: number; end: number } | null {
  const lower = xhtml.toLowerCase();
  let best: { start: number; end: number } | null = null;
  for (const prefix of FORBIDDEN_TAG_PREFIXES) {
    const open = `<${prefix}`;
    const openIdx = lower.indexOf(open, from);
    if (openIdx === -1) continue;
    // Find end: either a self-closing `/>` or a matching closing tag.
    // We scan forward, tracking depth of same-prefix tags so nested
    // macros are treated as one outermost block.
    const tagBodyEnd = lower.indexOf(">", openIdx);
    if (tagBodyEnd === -1) continue;
    const isSelfClosing = lower[tagBodyEnd - 1] === "/";
    if (isSelfClosing) {
      if (!best || openIdx < best.start) best = { start: openIdx, end: tagBodyEnd + 1 };
      continue;
    }
    // Paired: walk forward tracking same-prefix open/close depth.
    let depth = 1;
    let cursor = tagBodyEnd + 1;
    while (cursor < lower.length && depth > 0) {
      const nextOpen = lower.indexOf(`<${prefix}`, cursor);
      const nextClose = lower.indexOf(`</${prefix}`, cursor);
      if (nextClose === -1) break;
      if (nextOpen !== -1 && nextOpen < nextClose) {
        // Skip the open's `>` to avoid false depth on `<ac:* attr=">"`.
        const innerEnd = lower.indexOf(">", nextOpen);
        if (innerEnd === -1) break;
        // Self-closing inner tags don't change depth.
        if (lower[innerEnd - 1] !== "/") depth++;
        cursor = innerEnd + 1;
      } else {
        depth--;
        cursor = lower.indexOf(">", nextClose);
        if (cursor === -1) break;
        cursor++;
      }
    }
    if (depth === 0) {
      const end = cursor;
      if (!best || openIdx < best.start) best = { start: openIdx, end };
    }
  }
  return best;
}

export interface ExtractedMacro {
  /** Sentinel placeholder we substitute into the body. */
  sentinel: string;
  /** Original macro source (Confluence storage format), preserved byte-for-byte. */
  original: string;
}

export interface ExtractMacrosResult {
  /** Body with each macro replaced by its sentinel. */
  sanitized: string;
  /** Ordered list of macros — same order as their sentinel ids (0, 1, 2, …). */
  macros: ExtractedMacro[];
}

/**
 * Walk the body left-to-right, replacing each macro block with a
 * stable sentinel. Returns the sanitized body + the ordered macro list.
 */
export function extractMacros(xhtml: string): ExtractMacrosResult {
  const macros: ExtractedMacro[] = [];
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < xhtml.length) {
    const macro = findOutermostMacro(xhtml, cursor);
    if (!macro) {
      parts.push(xhtml.slice(cursor));
      break;
    }
    parts.push(xhtml.slice(cursor, macro.start));
    const sentinel = `${MACRO_SENTINEL_PREFIX}${macros.length}${MACRO_SENTINEL_SUFFIX}`;
    parts.push(sentinel);
    macros.push({ sentinel, original: xhtml.slice(macro.start, macro.end) });
    cursor = macro.end;
  }
  return { sanitized: parts.join(""), macros };
}

/**
 * Substitute each sentinel in `sanitized` with the corresponding
 * original macro block. Throws SentinelMismatchError on:
 *   • a sentinel id outside [0, macros.length)
 *   • a sentinel that appears more than once
 *   • a sentinel from the input list that doesn't appear at all
 *
 * Returns the re-injected body. Pure function.
 */
export function reinjectMacros(sanitized: string, macros: readonly ExtractedMacro[]): string {
  const seen = new Set<number>();
  let result = sanitized;
  let match: RegExpExecArray | null;
  MACRO_SENTINEL_RE.lastIndex = 0;
  // First pass — validate every sentinel id is known and unique.
  while ((match = MACRO_SENTINEL_RE.exec(sanitized)) !== null) {
    const id = Number(match[1]);
    if (!Number.isInteger(id) || id < 0 || id >= macros.length) {
      throw new SentinelMismatchError(
        `unknown sentinel id: ${match[0]} (only 0..${macros.length - 1} are valid)`,
      );
    }
    if (seen.has(id)) {
      throw new SentinelMismatchError(
        `sentinel ${match[0]} appeared more than once in drafter output`,
      );
    }
    seen.add(id);
  }
  // Second pass — every input macro must appear in the output.
  if (seen.size !== macros.length) {
    const missing: number[] = [];
    for (let i = 0; i < macros.length; i++) {
      if (!seen.has(i)) missing.push(i);
    }
    throw new SentinelMismatchError(
      `${missing.length} sentinel(s) missing from drafter output: ${missing
        .map((i) => `${MACRO_SENTINEL_PREFIX}${i}${MACRO_SENTINEL_SUFFIX}`)
        .join(", ")}`,
    );
  }
  // Third pass — substitute. Each sentinel appears exactly once at this
  // point so a simple replace is correct.
  for (let i = 0; i < macros.length; i++) {
    result = result.replace(macros[i]!.sentinel, macros[i]!.original);
  }
  return result;
}

export class SentinelMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SentinelMismatchError";
  }
}

// ────────────────────────────────────────────────────────────────────
// Drafter abstain reasons — exhaustive enum-like union
// ────────────────────────────────────────────────────────────────────

/**
 * Every reason the drafter can abstain. Persisted on
 * `DocUpdateProposal.draftError` and emitted on the `drafter.run`
 * observability log. UI surfaces the abstain banner keyed by this value.
 *
 * Adding a new reason requires:
 *   1. Append the value here.
 *   2. Handle it in the drafter's main switch (B1).
 *   3. Add an abstain banner copy in the frontend (E3).
 *   4. Update the system-design memo §6 abstain table.
 */
export type DrafterAbstainReason =
  | "no-consent"          // noLLMMode=true OR docBodyToLLM=false
  | "low-confidence"      // DocCodeMatch.score < 70 (auto_linked threshold)
  | "low-signal"          // Win #17: pre-drafter gate — ≤1 event + matchScore<50
  | "evergreen"           // DocSource.evergreen=true (aspirational doc)
  | "macro-bearing"       // current body contains <ac:*> macros
  | "macro-sentinel-mismatch" // L2: Claude dropped, modified, or hallucinated a macro sentinel
  | "oversized"           // current body or draft output > MAX_DRAFT_BODY_BYTES
  | "budget-exhausted"    // org's hourly token budget reached
  | "invalid-output"      // Claude returned malformed XHTML or invented an id
  | "missing-target"      // proposal's match has no target repo/spec
  | "fetch-failed"        // Confluence read failed (network, 4xx, 5xx)
  | "patch-malformed"     // Win #14: drafter JSON output failed parse / schema
  | "patch-not-applied"   // Win #14: at least one find had 0 or >1 matches
  | "structural-invalid"; // Win #14d: AST child-relationship constraint violated

/** Map the validator's failure reason to the drafter's abstain reason
 *  vocabulary. Keeps the two layers' types coupled in one place. */
export function abstainReasonForValidation(
  reason: ValidationFailureReason,
): DrafterAbstainReason {
  switch (reason) {
    case "oversized":
      return "oversized";
    case "macro-bearing":
      return "macro-bearing";
    case "malformed-xhtml":
      return "invalid-output";
  }
}

/** T1 — return a bounded ~400-char window of `raw` around the byte offset
 *  implied by a parser-error string like "...:line 4 column 950". If the
 *  detail string doesn't include a parseable position, return the first
 *  400 chars of `raw`. Used by the drafter's validator-failure log line
 *  to surface what Claude actually emitted, without dumping the whole
 *  response into logs.
 *
 *  Pure / deterministic. Never throws on weird input. */
export const SLICE_AROUND_ERROR_RADIUS = 200;
export function sliceAroundError(raw: string, parserDetail: string | undefined): string {
  const total = raw.length;
  if (total === 0) return "";
  const window = SLICE_AROUND_ERROR_RADIUS * 2;
  // Pattern matches both `line 4 column 950` and `4:950` forms.
  const m =
    /line\s+(\d+)\s+column\s+(\d+)/i.exec(parserDetail ?? "") ??
    /:(\d+):(\d+)\b/.exec(parserDetail ?? "");
  if (m === null) return raw.slice(0, window);
  const targetLine = Number(m[1]);
  const targetCol = Number(m[2]);
  if (!Number.isFinite(targetLine) || !Number.isFinite(targetCol)) {
    return raw.slice(0, window);
  }
  // Walk the string counting line breaks (\n) to find the offset of line
  // `targetLine`. Lines are 1-indexed in parser output; col is also 1-indexed.
  let offset = 0;
  let line = 1;
  while (line < targetLine && offset < total) {
    const nextNl = raw.indexOf("\n", offset);
    if (nextNl < 0) {
      offset = total;
      break;
    }
    offset = nextNl + 1;
    line++;
  }
  // Add (col - 1) to land on the column. Clamp to bounds.
  const center = Math.min(total, offset + Math.max(0, targetCol - 1));
  const start = Math.max(0, center - SLICE_AROUND_ERROR_RADIUS);
  const end = Math.min(total, center + SLICE_AROUND_ERROR_RADIUS);
  return raw.slice(start, end);
}

// ────────────────────────────────────────────────────────────────────
// Win #16 — Adaptive drafter routing (Sonnet ↔ Haiku per proposal)
// ────────────────────────────────────────────────────────────────────

/**
 * Observable proposal features at the moment of the drafter call.
 * `chooseDrafterRole` AND-gates on all of them: if ANY is unsafe for
 * Haiku, route to Sonnet. The orchestrator computes these from already-
 * loaded data — no extra DB reads.
 */
export interface DrafterRouteFeatures {
  bodyBytes: number;
  hasMacros: boolean;
  hasBreakingSignals: boolean;
  matchScore: number | null;
  eventCount: number;
}

export const DRAFTER_FAST_MAX_BODY_BYTES = 10_000;
export const DRAFTER_FAST_MAX_EVENTS = 5;
export const DRAFTER_FAST_MIN_MATCH_SCORE = 70;

/**
 * Win #16 — adaptive routing: return `"drafter-fast"` (Haiku 4.5) ONLY
 * when every safety condition holds. Any single failing condition routes
 * to `"drafter"` (Sonnet 4.6). Conservative by design — quality regression
 * on Haiku is harder to detect than a slightly-slower Sonnet run.
 */
export function chooseDrafterRole(
  f: DrafterRouteFeatures,
): "drafter" | "drafter-fast" {
  const safeForHaiku =
    f.bodyBytes < DRAFTER_FAST_MAX_BODY_BYTES &&
    !f.hasMacros &&
    !f.hasBreakingSignals &&
    (f.matchScore ?? 0) >= DRAFTER_FAST_MIN_MATCH_SCORE &&
    f.eventCount <= DRAFTER_FAST_MAX_EVENTS;
  return safeForHaiku ? "drafter-fast" : "drafter";
}

// ────────────────────────────────────────────────────────────────────
// Win #14 — Diff-only output: content-anchored JSON patches
// ────────────────────────────────────────────────────────────────────
//
// The drafter previously returned a FULL UPDATED BODY (~9K output tokens
// for a 36KB body, dominated by unchanged content). Win #14 switches the
// output to structured patches: each patch has a `find` snippet (must
// match the current body exactly once) and a `with` replacement. Output
// shrinks 5-10× → generation drops 259s → ~30-90s.
//
// Two strict invariants:
//   1. `find` must appear EXACTLY ONCE in the body at the time the patch
//      is applied. Zero matches OR multiple matches → abstain.
//   2. Patches apply IN ORDER. Each patch sees the result of all
//      previous patches.
//
// No partial application: if any patch fails, the whole drafter run
// abstains. The original body is never modified.

/** A single content-anchored patch operation. MVP: `replace` only.
 *  Insertions and deletions express as replace (insertion: include a
 *  nearby anchor in both find and with; deletion: with = ""). */
export interface Patch {
  op: "replace";
  find: string;
  with: string;
}

/** The full drafter output document. Replaces the previous free-text
 *  XHTML + Sources-footer output. */
export interface PatchDocument {
  patches: readonly Patch[];
  sources: {
    events: readonly string[];
    signals: readonly string[];
  };
}

/** Strip markdown code-fence wrapping from a drafter JSON output.
 *  Claude regresses to wrapping JSON output in ```json ... ``` despite
 *  explicit "no markdown fences" prompt instructions, sometimes with
 *  a brief preamble ("Here is the JSON:") or no trailing newline
 *  before the closing fence. Extracts the content between the FIRST
 *  ``` and the matching closing ``` — tolerant of optional `json`
 *  language tag, optional surrounding prose, and missing newlines.
 *  Idempotent on already-clean output. */
export function stripMarkdownFences(raw: string): string {
  // [\s\S]*? = non-greedy any-character (including newlines).
  const fenceMatch = raw.match(/```(?:json|JSON)?\s*([\s\S]*?)\s*```/);
  if (fenceMatch !== null && fenceMatch[1] !== undefined) {
    return fenceMatch[1].trim();
  }
  return raw.trim();
}

/** Parse + schema-validate the drafter's JSON output. Throws with a
 *  human-readable message on any malformedness — caller catches and
 *  abstains with `patch-malformed`. */
export function parsePatchOutput(raw: string): PatchDocument {
  const cleaned = stripMarkdownFences(raw);
  let json: unknown;
  try {
    json = JSON.parse(cleaned);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`JSON parse failed: ${detail}`);
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new Error("output must be a JSON object");
  }
  const doc = json as Record<string, unknown>;
  if (!Array.isArray(doc.patches)) {
    throw new Error("`patches` must be an array");
  }
  const patches: Patch[] = doc.patches.map((p, i) => {
    if (p === null || typeof p !== "object" || Array.isArray(p)) {
      throw new Error(`patches[${i}] must be an object`);
    }
    const patch = p as Record<string, unknown>;
    if (patch.op !== "replace") {
      throw new Error(`patches[${i}].op must be "replace" (got ${JSON.stringify(patch.op)})`);
    }
    if (typeof patch.find !== "string") {
      throw new Error(`patches[${i}].find must be a string`);
    }
    if (typeof patch.with !== "string") {
      throw new Error(`patches[${i}].with must be a string`);
    }
    if (patch.find.length === 0) {
      throw new Error(`patches[${i}].find must be non-empty`);
    }
    return { op: "replace", find: patch.find, with: patch.with };
  });
  if (doc.sources === null || typeof doc.sources !== "object" || Array.isArray(doc.sources)) {
    throw new Error("`sources` must be an object with events[] and signals[]");
  }
  const sourcesObj = doc.sources as Record<string, unknown>;
  if (!Array.isArray(sourcesObj.events) || !sourcesObj.events.every((id) => typeof id === "string")) {
    throw new Error("`sources.events` must be an array of strings");
  }
  if (!Array.isArray(sourcesObj.signals) || !sourcesObj.signals.every((id) => typeof id === "string")) {
    throw new Error("`sources.signals` must be an array of strings");
  }
  return {
    patches,
    sources: {
      events: sourcesObj.events as string[],
      signals: sourcesObj.signals as string[],
    },
  };
}

/** Result of applying a patch set. On failure includes the index of the
 *  failing patch + a machine-readable reason for telemetry. */
export type ApplyPatchesResult =
  | { ok: true; body: string }
  | { ok: false; reason: "find-not-found" | "find-ambiguous"; patchIndex: number; find: string };

/** Apply patches in order. Each patch's `find` must appear exactly once
 *  in the current state (post-previous-patches). All-or-nothing: on any
 *  failure the original body is returned untouched alongside `ok: false`. */
export function applyPatches(body: string, patches: readonly Patch[]): ApplyPatchesResult {
  let current = body;
  for (let i = 0; i < patches.length; i++) {
    const { find, with: replacement } = patches[i]!;
    const idx = current.indexOf(find);
    if (idx === -1) {
      return { ok: false, reason: "find-not-found", patchIndex: i, find };
    }
    if (current.indexOf(find, idx + 1) !== -1) {
      return { ok: false, reason: "find-ambiguous", patchIndex: i, find };
    }
    current = current.slice(0, idx) + replacement + current.slice(idx + find.length);
  }
  return { ok: true, body: current };
}

// ────────────────────────────────────────────────────────────────────
// Win #14c — Auto-repair common HTML5 regressions in Claude output
// ────────────────────────────────────────────────────────────────────
//
// Live e2e exposed that Claude regresses to HTML5 conventions inside
// patch `with` strings — emitting `<td>cell A<td>cell B` (no closing
// `</td>`) where XHTML requires explicit closure. Existing
// `validateDraftBody` correctly rejected this. Win #14c repairs the 2
// patterns we've actually observed BEFORE validation, so the drafter
// can ship a clean body instead of abstaining on a known fixable issue.
//
// Scope discipline: only repairs the 2 named patterns. Unknown
// malformedness propagates to `validateDraftBody` as `invalid-output`
// abstain — we add new repair patterns only when we see them.
//
// Observability: every repair is logged AND surfaces on
// `DocUpdateProposal.draftAutoRepairs` so reviewers see what was
// mutated post-Claude. No silent mutation.

export type AutoRepairPattern = "td-unclosed" | "li-unclosed";

export interface AutoRepair {
  pattern: AutoRepairPattern;
  count: number;
  /** First ~60 chars of context for ONE example occurrence — surfaced
   *  to the reviewer so they can see what was mutated. */
  example: string;
}

export interface AutoRepairResult {
  repaired: string;
  repairs: readonly AutoRepair[];
}

/** Max repair iterations before bailing. Safety cap against infinite
 *  loops on weird inputs where each insertion creates a new error. */
const MAX_REPAIR_ITERATIONS = 20;

const REPAIR_WRAPPER_OPEN = "<antatlas-root>";
const REPAIR_WRAPPER_CLOSE = "</antatlas-root>";

/** Parse the error message from `checkXhtmlWellFormed`. Format from
 *  fast-xml-parser:
 *    "Expected closing tag 'td' (opened in line N, col M) instead of
 *     closing tag 'tr'.:LINE:COL" */
interface ParserExpectError {
  expectedTag: string;
  foundTag: string;
  openingLine: number;
  openingCol: number;
  errorLine: number;
  errorCol: number;
}

export function parseExpectClosingTagError(detail: string): ParserExpectError | null {
  const m = detail.match(
    /Expected closing tag '([\w:-]+)' \(opened in line (\d+), col (\d+)\) instead of closing tag '([\w:-]+)'\.\s*:(\d+):(\d+)/,
  );
  if (m === null) return null;
  return {
    expectedTag: m[1]!,
    openingLine: parseInt(m[2]!, 10),
    openingCol: parseInt(m[3]!, 10),
    foundTag: m[4]!,
    errorLine: parseInt(m[5]!, 10),
    errorCol: parseInt(m[6]!, 10),
  };
}

/** Convert 1-indexed (line, col) to a 0-indexed character offset in `s`.
 *  Returns a clamped offset on out-of-range inputs (never throws). */
export function offsetFromLineCol(s: string, line: number, col: number): number {
  let offset = 0;
  let currentLine = 1;
  while (currentLine < line && offset < s.length) {
    const nl = s.indexOf("\n", offset);
    if (nl === -1) return s.length;
    offset = nl + 1;
    currentLine++;
  }
  return Math.min(s.length, offset + Math.max(0, col - 1));
}

/** Win #14c — auto-repair unclosed `<td>` and `<li>` tags. AST-aware
 *  via `fast-xml-parser` (the validator), NOT regex on the raw input —
 *  avoids false positives inside `<code>` / `<pre>` blocks. The repair
 *  position is computed from the parser's reported "opened at" offset
 *  and walks forward to find the next same-tag opening. Idempotent. */
export function autoRepairXhtml(body: string): AutoRepairResult {
  let wrapped = `${REPAIR_WRAPPER_OPEN}${body}${REPAIR_WRAPPER_CLOSE}`;
  const repairs: AutoRepair[] = [];
  for (let i = 0; i < MAX_REPAIR_ITERATIONS; i++) {
    const validation = tryParseWrapped(wrapped);
    if (validation.ok) break;
    const attempt = parseExpectClosingTagError(validation.detail);
    if (attempt === null) break;
    const pattern: AutoRepairPattern | null =
      attempt.expectedTag === "td"
        ? "td-unclosed"
        : attempt.expectedTag === "li"
        ? "li-unclosed"
        : null;
    if (pattern === null) break;

    // Find where the OPENING <td> / <li> was reported. Walk forward
    // looking for the NEXT same-tag opening; that's where the unclosed
    // tag should have ended semantically. If no next opening exists,
    // insert just before the error position (where </tr> or </ul> sits).
    const openingOffset = offsetFromLineCol(wrapped, attempt.openingLine, attempt.openingCol);
    const errorOffset = offsetFromLineCol(wrapped, attempt.errorLine, attempt.errorCol);
    const openTagPattern = `<${attempt.expectedTag}`;
    // Search starts AFTER the first character of the opening tag (so we
    // don't re-match the same opening).
    const nextOpenIdx = wrapped.indexOf(openTagPattern, openingOffset + 1);
    const insertionOffset =
      nextOpenIdx !== -1 && nextOpenIdx < errorOffset ? nextOpenIdx : errorOffset;
    const closingTag = `</${attempt.expectedTag}>`;
    const exampleStart = Math.max(0, insertionOffset - 30);
    const example = wrapped.slice(exampleStart, insertionOffset + 30);
    wrapped =
      wrapped.slice(0, insertionOffset) + closingTag + wrapped.slice(insertionOffset);

    const existing = repairs.find((r) => r.pattern === pattern);
    if (existing !== undefined) {
      existing.count += 1;
    } else {
      repairs.push({ pattern, count: 1, example: example.slice(0, 60) });
    }
  }
  const unwrapped = wrapped.slice(
    REPAIR_WRAPPER_OPEN.length,
    wrapped.length - REPAIR_WRAPPER_CLOSE.length,
  );
  return { repaired: unwrapped, repairs };
}

/** Internal — wraps + parses without leaking the parser construction. */
function tryParseWrapped(wrapped: string): { ok: true } | { ok: false; detail: string } {
  try {
    const parser = new XMLParser({ ignoreAttributes: false, allowBooleanAttributes: true });
    parser.parse(wrapped, true);
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

// ────────────────────────────────────────────────────────────────────
// Win #14d — Structural-validity check (parent-child constraints)
// ────────────────────────────────────────────────────────────────────
//
// `validateDraftBody` checks well-formedness (every open tag has a
// matching close). It does NOT check structural validity: `<td>` could
// be well-formed as a child of `<div>` instead of `<tr>`. Win #14d
// adds that orthogonal check via an AST walker with a small set of
// principled rules.
//
// New abstain reason `structural-invalid` covers this.

export interface StructuralViolation {
  tag: string;
  /** Tags that would be valid direct parents. */
  expectedParents: readonly string[];
  /** Actual direct parent tag, or null if `tag` is top-level. */
  actualParent: string | null;
}

/** Constraint table: tag → list of valid direct parents. `<tbody>`,
 *  `<thead>`, and `<tfoot>` are NOT in the system-prompt allowed-tags
 *  set, but Confluence's renderer inserts them around `<tr>`, so the
 *  drafter sees them in real-world bodies. Allow them as parents
 *  rather than flag them as violations on every table-bearing doc. */
const STRUCTURAL_RULES: Record<string, readonly string[]> = {
  td: ["tr"],
  th: ["tr"],
  tr: ["table", "tbody", "thead", "tfoot"],
  li: ["ul", "ol"],
};

/** Win #14d — return any direct-parent violations. Empty array = body
 *  passes structural validity. Caller (`generateDocUpdateDraft`) abstains
 *  with `structural-invalid` on a non-empty return. */
export function assertStructuralConstraints(body: string): readonly StructuralViolation[] {
  const wrapped = `<antatlas-root>${body}</antatlas-root>`;
  let parsed: unknown;
  try {
    const parser = new XMLParser({
      ignoreAttributes: true,
      preserveOrder: true,
      parseTagValue: false,
    });
    parsed = parser.parse(wrapped);
  } catch {
    // checkXhtmlWellFormed runs before us in the orchestrator; if a
    // caller hits this directly on malformed input, return no
    // violations — well-formedness is the right gate to surface first.
    return [];
  }
  const violations: StructuralViolation[] = [];
  walkForStructuralViolations(parsed, null, violations);
  return violations;
}

function walkForStructuralViolations(
  node: unknown,
  parentTag: string | null,
  out: StructuralViolation[],
): void {
  if (node === null || node === undefined) return;
  if (typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkForStructuralViolations(child, parentTag, out);
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key.startsWith("#") || key.startsWith(":")) continue;
    const normalised = key.toLowerCase();
    const rule = STRUCTURAL_RULES[normalised];
    if (rule !== undefined && (parentTag === null || !rule.includes(parentTag))) {
      out.push({
        tag: normalised,
        expectedParents: rule,
        actualParent: parentTag,
      });
    }
    walkForStructuralViolations(value, normalised, out);
  }
}
