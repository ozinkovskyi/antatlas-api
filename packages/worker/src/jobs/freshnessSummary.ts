// S2.2 — change-summary builder for computeFreshness.
//
// Replaces the old SHA-only commit list with rich, provenance-anchored input:
//   • RepoChangeEvent rows with the real commit HEADLINE (no body)
//   • Top-3 SpecChangeSignal rows with pointer + changeType + before/after
//   • Match status + confidence so the model can hedge phrasing on weak matches
//
// Every summary ends with a "Sources" line listing the IDs that fed it; a CI
// guard rejects any output whose footer references an ID outside the provided
// set, blocking the LLM from inventing pointers.

import type { FreshnessState, MatchStatus } from "@prisma/client";

const MAX_EVENT_HEADLINES = 10;
const MAX_SIGNAL_ROWS = 3;
const MAX_FRAGMENT_CHARS = 2000;        // matches the ≤2KB convention from the
                                        // SpecChangeSignal writer comment.

export interface EventEvidence {
  id: string;
  commitHeadline: string | null;
  authorLogin: string | null;
  authoredAt: Date;
}

export interface SignalEvidence {
  id: string;
  changeType: string;
  pointer: string;
  before: unknown;
  after: unknown;
}

export interface SummaryInput {
  docTitle: string;
  freshnessState: FreshnessState;
  matchStatus: MatchStatus | null;
  /** DocCodeMatch.score (internal 0-100 scale) — surfaced so the model can
   *  hedge when the link itself is low-confidence. */
  matchScore: number | null;
  events: EventEvidence[];
  signals: SignalEvidence[];
}

export interface SummaryResult {
  /** The text persisted to FreshnessScore.changeSummary. Always ends with a
   *  "Sources: …" line; never null when the caller decides to summarise. */
  summary: string;
  /** True iff the text came from Claude (false = deterministic fallback). */
  fromLLM: boolean;
}

/** Build the user-message body that Claude sees. Pure function — no I/O. */
export function buildSummaryPrompt(input: SummaryInput): string {
  const { docTitle, freshnessState, matchStatus, matchScore, events, signals } = input;

  const confidenceLine =
    matchScore !== null
      ? `MATCH: status=${matchStatus ?? "unknown"}, confidence=${matchScore}/100`
      : `MATCH: status=${matchStatus ?? "unknown"}`;

  const commitLines = events.slice(0, MAX_EVENT_HEADLINES).map((e) => {
    const headline = e.commitHeadline ?? "(no message)";
    const author = e.authorLogin ?? "unknown";
    const day = e.authoredAt.toISOString().slice(0, 10);
    return `- id=${e.id} | ${day} by ${author}: ${headline}`;
  });

  const signalLines = signals.slice(0, MAX_SIGNAL_ROWS).map((s) => {
    const before = fragment(s.before);
    const after = fragment(s.after);
    return [
      `- id=${s.id} | ${s.changeType} at ${s.pointer}`,
      `    before: ${before}`,
      `    after:  ${after}`,
    ].join("\n");
  });

  return [
    `DOCUMENTATION PAGE: "${docTitle}"`,
    `FRESHNESS STATE: ${freshnessState}`,
    confidenceLine,
    "",
    commitLines.length > 0 ? `COMMITS SINCE DOC WAS LAST UPDATED:\n${commitLines.join("\n")}` : "COMMITS SINCE DOC WAS LAST UPDATED: (none)",
    "",
    signalLines.length > 0 ? `BREAKING SPEC SIGNALS (top ${MAX_SIGNAL_ROWS}):\n${signalLines.join("\n")}` : "BREAKING SPEC SIGNALS: (none)",
    "",
    "End your response with a Sources line referencing ONLY the IDs above:",
    `  Sources: events=[<event-ids>], signals=[<signal-ids>]`,
  ].join("\n");
}

function fragment(value: unknown): string {
  if (value === null || value === undefined) return "(none)";
  const str = typeof value === "string" ? value : JSON.stringify(value);
  if (str.length <= MAX_FRAGMENT_CHARS) return str;
  return str.slice(0, MAX_FRAGMENT_CHARS) + "…";
}

/**
 * Deterministic summary used when LLM is disabled or fails. Never blank.
 * Pure function — also useful for testing the Sources footer shape without
 * stubbing Claude.
 */
export function buildDeterministicSummary(input: SummaryInput): string {
  const { freshnessState, signals, events } = input;
  const head = (() => {
    if (signals.length > 0) {
      const s = signals[0]!;
      return `Doc is ${freshnessState}: ${s.changeType} at ${s.pointer}.`;
    }
    if (events.length > 0) {
      const e = events[0]!;
      const headline = e.commitHeadline ?? "code change";
      return `Doc is ${freshnessState}: ${headline}.`;
    }
    return `Doc is ${freshnessState}.`;
  })();

  return appendSourcesFooter(head, input);
}

/** Append (or replace) the trailing "Sources: …" line. Used by the
 *  deterministic path and as a recovery hook when the model omits it. */
export function appendSourcesFooter(body: string, input: SummaryInput): string {
  const eventIds = input.events.slice(0, MAX_EVENT_HEADLINES).map((e) => e.id);
  const signalIds = input.signals.slice(0, MAX_SIGNAL_ROWS).map((s) => s.id);
  const footer = `Sources: events=[${eventIds.join(",")}], signals=[${signalIds.join(",")}]`;
  const trimmed = stripTrailingSourcesFooters(body);
  return `${trimmed}\n\n${footer}`;
}

/** Win #28 — strip ANY number of trailing `Sources: events=[…], signals=[…]`
 *  blocks from a body. Used in two places:
 *    1. Drafter: clean the fetched Confluence currentBody BEFORE sending
 *       to Claude, so old footers don't leak into patches.
 *    2. Writeback: strip BEFORE writing to Confluence so the published
 *       page never accumulates internal-only audit footers.
 *
 *  Win #30 — Confluence wraps the Sources line in `<p>...</p>` (sometimes
 *  with attributes like `<p local-id="...">`) when it renders our publish
 *  output and stores it back as XHTML. The previous regex only matched
 *  PLAIN-TEXT trailing footers and missed the wrapped variant — Sources
 *  lines kept leaking into the published page. The pattern now tolerates:
 *    • plain text:                 \nSources: events=[…], signals=[…]
 *    • Confluence-wrapped:         <p>Sources: events=[…], signals=[…]</p>
 *    • Wrapped with attributes:    <p local-id="abc">Sources: …</p>
 *    • Mixed accumulation across publishes
 *
 *  Loops until idempotent to handle legacy bodies with N stacked footers.
 */
const TRAILING_SOURCES_PATTERN =
  /\s*(?:<p\b[^>]*>\s*)?Sources:\s*events=\[[^\]]*\],\s*signals=\[[^\]]*\]\s*(?:<\/p>)?\s*$/i;

export function stripTrailingSourcesFooters(body: string): string {
  let prev = body;
  while (true) {
    const next = prev.replace(TRAILING_SOURCES_PATTERN, "").trimEnd();
    if (next === prev) return prev;
    prev = next;
  }
}

/**
 * Traceability check: scan the LLM output's "Sources" line for IDs and assert
 * every one was in the input set. Throws on violation — the caller catches
 * and falls back to the deterministic summary so a confabulating model can
 * never poison the persisted record.
 */
export class UnknownSourceIdError extends Error {
  constructor(public readonly unknownIds: readonly string[]) {
    super(`Summary referenced unknown source IDs: ${unknownIds.join(", ")}`);
    this.name = "UnknownSourceIdError";
  }
}

export function assertSourcesAreSubset(summary: string, input: SummaryInput): void {
  const allowedEvents = new Set(input.events.map((e) => e.id));
  const allowedSignals = new Set(input.signals.map((s) => s.id));
  const sourcesLine = extractSourcesLine(summary);
  if (sourcesLine === null) return;                  // no footer — caller will append

  const events = parseIdList(sourcesLine, "events");
  const signals = parseIdList(sourcesLine, "signals");

  const unknown: string[] = [];
  for (const id of events) if (!allowedEvents.has(id)) unknown.push(id);
  for (const id of signals) if (!allowedSignals.has(id)) unknown.push(id);
  if (unknown.length > 0) {
    throw new UnknownSourceIdError(unknown);
  }
}

/**
 * Pull the trailing `Sources: events=[…], signals=[…]` line out of an LLM
 * output, returning the matched line (or null when no footer is present).
 * Exported so the F3 drafter (B1) can also strip the footer before running
 * body-level validation — both LLM surfaces share the contract.
 */
export function extractSourcesLine(summary: string): string | null {
  const m = /(?:^|\n)Sources:\s*events=\[[^\]]*\],\s*signals=\[[^\]]*\]\s*$/i.exec(summary);
  return m ? m[0]!.trim() : null;
}

function parseIdList(sourcesLine: string, kind: "events" | "signals"): string[] {
  const re = new RegExp(`${kind}=\\[([^\\]]*)\\]`, "i");
  const m = re.exec(sourcesLine);
  if (!m || !m[1]) return [];
  return m[1]
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Run the LLM call (when allowed), validate the Sources footer, and fall back
 * to the deterministic summary on any failure. Caller provides the LLM bridge
 * so this module stays pure of network code (easy to unit-test).
 */
export async function produceSummary(
  input: SummaryInput,
  opts: {
    callClaude: (system: string, user: string) => Promise<string>;
    systemPrompt: string;
    noLLMMode: boolean;
    onLLMFailure?: (err: unknown) => void;
  },
): Promise<SummaryResult> {
  if (opts.noLLMMode) {
    return { summary: buildDeterministicSummary(input), fromLLM: false };
  }

  const prompt = buildSummaryPrompt(input);
  try {
    const raw = await opts.callClaude(opts.systemPrompt, prompt);
    if (!raw || raw.trim().length === 0) {
      return { summary: buildDeterministicSummary(input), fromLLM: false };
    }
    // Hard-fail on any invented ID. The caller's catch falls back to the
    // deterministic summary — we never persist a poisoned footer.
    assertSourcesAreSubset(raw, input);
    // If the model omitted the footer, append a correct one from the input.
    const withFooter = /Sources:\s*events=\[/i.test(raw) ? raw : appendSourcesFooter(raw, input);
    return { summary: withFooter, fromLLM: true };
  } catch (err) {
    opts.onLLMFailure?.(err);
    return { summary: buildDeterministicSummary(input), fromLLM: false };
  }
}
