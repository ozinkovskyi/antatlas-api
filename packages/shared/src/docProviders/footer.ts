import type { AttributionFooter, DocProviderName } from "./types.js";

// ADR-001 — render the AttributionFooter in provider-native syntax.
// Source of truth for "who approved" stays in AntAtlas DB; the footer
// is the human-readable artifact on the doc itself so a reviewer
// opening the page can see attribution without context-switching.

const FOOTER_SENTINEL = "antatlas-attribution-footer";

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}

/**
 * Render the footer in provider-native syntax. Confluence gets XHTML
 * (storage-format compliant); Markdown providers get plain Markdown.
 *
 * The footer wraps a sentinel `data-antatlas` attribute (Confluence)
 * or HTML comment markers (Markdown providers) so a future rewrite can
 * detect "is there already an AntAtlas footer in this body?" and
 * replace it cleanly instead of stacking duplicates.
 */
export function renderAttributionFooter(
  provider: DocProviderName,
  footer: AttributionFooter,
): string {
  const date = isoDate(footer.approvedAt);
  const name = footer.approverDisplayName;

  switch (provider) {
    case "confluence":
      // XHTML / Confluence storage format. Atlassian's parser tolerates
      // <hr/> + <p> with inline <em>; the `data-antatlas` attribute is
      // preserved by the API roundtrip.
      return [
        `<hr/>`,
        `<p data-antatlas="${FOOTER_SENTINEL}">`,
        `<em>Updated via AntAtlas. Approved by ${escapeXml(name)} on ${date}. `,
        `<a href="${escapeXml(footer.antatlasProposalUrl)}">View in AntAtlas</a>.</em>`,
        `</p>`,
      ].join("");

    case "notion":
    case "gitbook":
      // Plain Markdown footer. HTML-comment sentinel survives most
      // Markdown renderers untouched.
      return [
        "",
        "---",
        `<!-- ${FOOTER_SENTINEL} -->`,
        `> _Updated via AntAtlas. Approved by ${name} on ${date}. [View in AntAtlas](${footer.antatlasProposalUrl})._`,
        "",
      ].join("\n");

    case "gdocs":
      // Google Docs uses batchUpdate requests, not a body string. This
      // helper returns a placeholder; the gdocs adapter (when shipped)
      // will translate this struct directly into Docs API requests.
      return JSON.stringify({
        kind: FOOTER_SENTINEL,
        text: `Updated via AntAtlas. Approved by ${name} on ${date}. ${footer.antatlasProposalUrl}`,
      });

    case "antatlas-native":
      // AntAtlas-native docs store attribution as a structured field on
      // the doc record itself; UI renders it natively. Return a
      // marker — callers must NOT inline this into a body string.
      return `__ANTATLAS_NATIVE_ATTRIBUTION__:${footer.approverClerkUserId}`;

    default:
      // Exhaustiveness check — TypeScript flags this at compile time
      // when DocProviderName is extended.
      return ((_: never) => "")(provider);
  }
}

/** Detect whether a doc body already contains an AntAtlas footer.
 *  Used by the next-write path to avoid stacking footers when the
 *  drafter regenerates a body. Returns the substring to remove (caller
 *  performs the replacement). */
export function findExistingFooter(
  provider: DocProviderName,
  body: string,
): { startIndex: number; length: number } | null {
  switch (provider) {
    case "confluence": {
      const re = new RegExp(
        `<hr/>\\s*<p\\s+data-antatlas="${FOOTER_SENTINEL}"[\\s\\S]*?<\\/p>`,
        "g",
      );
      const match = re.exec(body);
      return match ? { startIndex: match.index, length: match[0].length } : null;
    }
    case "notion":
    case "gitbook": {
      const re = new RegExp(
        `\\n?---\\n<!-- ${FOOTER_SENTINEL} -->\\n>.*?(?:\\n|$)`,
        "g",
      );
      const match = re.exec(body);
      return match ? { startIndex: match.index, length: match[0].length } : null;
    }
    default:
      return null;
  }
}

/** Strip any existing AntAtlas footer + append a fresh one. The
 *  one-call convenience helper used by every provider's `write` path. */
export function applyAttributionFooter(
  provider: DocProviderName,
  body: string,
  footer: AttributionFooter,
): string {
  const existing = findExistingFooter(provider, body);
  const stripped = existing
    ? body.slice(0, existing.startIndex) +
      body.slice(existing.startIndex + existing.length)
    : body;
  return stripped + renderAttributionFooter(provider, footer);
}
