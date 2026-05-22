// Win #31 — strip any trailing "Sources: events=[…], signals=[…]" footer
// from a body. Used in three places:
//   1. Drafter orchestrator: strip the fetched Confluence body BEFORE
//      sending to Claude (so old leaked footers don't end up in patches).
//   2. Drafter persist: strip BEFORE writing draftBody to DB (so the
//      audit-only footer never lives in customer-visible content).
//   3. Writeback: strip BEFORE publishing to Confluence (defense in
//      depth for legacy draftBody rows that already have the footer).
//
// The footer was always redundant — DocUpdateProposal.draftEventIds[]
// and draftSignalIds[] are the canonical audit storage. The line in
// the body was a copy that leaked into UI surfaces.
//
// Tolerates:
//   • plain text          — Sources: events=[…], signals=[…]
//   • Confluence wrap     — <p>Sources: …</p>
//   • Wrap + attributes   — <p local-id="abc">Sources: …</p>
//   • Mixed accumulation  — multiple stacked footers from legacy publishes
//
// Loops until idempotent so legacy bodies with N stacked footers settle
// to a clean string in one call.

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
