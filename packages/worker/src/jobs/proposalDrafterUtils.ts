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
} from "./freshnessSummary.js";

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
  | "evergreen"           // DocSource.evergreen=true (aspirational doc)
  | "macro-bearing"       // current body contains <ac:*> macros
  | "oversized"           // current body or draft output > MAX_DRAFT_BODY_BYTES
  | "budget-exhausted"    // org's hourly token budget reached
  | "invalid-output"      // Claude returned malformed XHTML or invented an id
  | "missing-target"      // proposal's match has no target repo/spec
  | "fetch-failed";       // Confluence read failed (network, 4xx, 5xx)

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
