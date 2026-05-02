import { createHash } from "node:crypto";

// P2.1 — structural fingerprint of a doc page.
//
// Replaces full-body storage. The fingerprint captures enough about the page
// shape to detect "did the doc change in a way that matters" without keeping
// the words. Three deterministic signals only:
//
//   • headings  — h1-h6 text content, in order
//   • linkUrls  — outbound URLs (deduped, sorted)
//   • codeBlockHashes — sha256 prefix of code block contents (deduped, sorted)
//
// What this WILL detect: section added/removed/renamed, code example replaced,
// link added/removed. What this WON'T detect: prose rewording, link target
// renamed under same URL, code-block reformat (whitespace-only change still
// hashes the same — intentional). The matcher uses this for "doc changed
// non-trivially" signal; for actual content matching we go ephemeral fetch.

export interface StructuralFingerprint {
  version: 1;
  headings: string[];
  linkUrls: string[];
  codeBlockHashes: string[];
  contentLength: number;
}

const MAX_HEADINGS = 100;
const MAX_LINKS = 200;
const MAX_CODE_BLOCKS = 100;
const HASH_PREFIX_LEN = 16;

/** Extract a structural fingerprint from a doc body. Auto-detects between:
 *
 *   • Confluence "storage format" (HTML-like XML) — the default we request
 *     today via `body-format=storage`.
 *   • Atlassian Document Format (ADF) — JSON tree, optional fallback for
 *     environments that switch to `body-format=atlas_doc_format`.
 *
 *  Tolerates malformed input — never throws, returns what it could find.
 *  When ADF JSON parses cleanly but is shape-unrecognized, falls back to
 *  the HTML extractor (the JSON serialization itself is benign — the
 *  extractor would just find nothing in it). */
export function extractStructuralFingerprint(content: string | null | undefined): StructuralFingerprint {
  const empty: StructuralFingerprint = {
    version: 1,
    headings: [],
    linkUrls: [],
    codeBlockHashes: [],
    contentLength: 0,
  };
  if (!content) return empty;

  // P3.B.6 — try ADF first when the input looks like JSON. The shape check
  // is conservative: we only treat it as ADF when the root is `{type:"doc"}`
  // because random JSON could parse but mean nothing structural.
  const adf = tryParseAdf(content);
  if (adf) {
    const out = extractFromAdf(adf);
    return {
      version: 1,
      headings: out.headings.slice(0, MAX_HEADINGS),
      linkUrls: uniqueSorted(out.linkUrls).slice(0, MAX_LINKS),
      codeBlockHashes: uniqueSorted(out.codeBlockHashes).slice(0, MAX_CODE_BLOCKS),
      contentLength: Buffer.byteLength(content, "utf8"),
    };
  }

  const headings = extractHeadings(content).slice(0, MAX_HEADINGS);
  const linkUrls = uniqueSorted(extractLinkUrls(content)).slice(0, MAX_LINKS);
  const codeBlockHashes = uniqueSorted(extractCodeBlocks(content).map(hash16)).slice(0, MAX_CODE_BLOCKS);

  return {
    version: 1,
    headings,
    linkUrls,
    codeBlockHashes,
    contentLength: Buffer.byteLength(content, "utf8"),
  };
}

// ─── ADF (Atlassian Document Format) ─────────────────────────────────────

interface AdfNode {
  type?: string;
  attrs?: Record<string, unknown>;
  text?: string;
  marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
  content?: AdfNode[];
}

function tryParseAdf(input: string): AdfNode | null {
  // Cheap pre-check before JSON.parse — most real-world docs are HTML and
  // we don't want to pay the parse cost just to throw the result away.
  const trimmed = input.trimStart();
  if (!trimmed.startsWith("{")) return null;
  try {
    const doc = JSON.parse(input) as unknown;
    if (
      doc &&
      typeof doc === "object" &&
      (doc as AdfNode).type === "doc" &&
      Array.isArray((doc as AdfNode).content)
    ) {
      return doc as AdfNode;
    }
  } catch {
    // not JSON — fall through to HTML
  }
  return null;
}

function extractFromAdf(root: AdfNode): {
  headings: string[];
  linkUrls: string[];
  codeBlockHashes: string[];
} {
  const headings: string[] = [];
  const linkUrls: string[] = [];
  const codeBlockHashes: string[] = [];

  const walk = (node: AdfNode | undefined) => {
    if (!node || typeof node !== "object") return;
    switch (node.type) {
      case "heading": {
        const text = collectText(node).trim();
        if (text) headings.push(text);
        break;
      }
      case "codeBlock": {
        const text = collectText(node).trim();
        if (text) codeBlockHashes.push(hash16(text));
        // Don't descend — text is already collected.
        return;
      }
      case "inlineCard":
      case "blockCard": {
        // ADF link cards carry the URL in attrs.url.
        const url = node.attrs?.url;
        if (typeof url === "string") linkUrls.push(url);
        break;
      }
    }
    if (Array.isArray(node.marks)) {
      for (const mark of node.marks) {
        if (mark?.type === "link") {
          const href = mark.attrs?.href;
          if (typeof href === "string") linkUrls.push(href);
        }
      }
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child);
    }
  };

  walk(root);
  return { headings, linkUrls, codeBlockHashes };
}

function collectText(node: AdfNode | undefined): string {
  if (!node) return "";
  if (typeof node.text === "string") return node.text;
  if (!Array.isArray(node.content)) return "";
  return node.content.map(collectText).join("");
}

function extractHeadings(html: string): string[] {
  const out: string[] = [];
  const re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const text = stripTags(m[2] ?? "").trim();
    if (text) out.push(text);
  }
  return out;
}

function extractLinkUrls(html: string): string[] {
  const out: string[] = [];
  // <a href="..."> in normal HTML, plus Confluence storage <ri:url ri:value="...">
  const aRe = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi;
  const riRe = /<ri:url\b[^>]*\bri:value\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = aRe.exec(html)) !== null) if (m[1]) out.push(m[1]);
  while ((m = riRe.exec(html)) !== null) if (m[1]) out.push(m[1]);
  return out;
}

function extractCodeBlocks(html: string): string[] {
  const out: string[] = [];
  // Confluence storage: <ac:structured-macro ac:name="code">...<ac:plain-text-body><![CDATA[...]]></ac:plain-text-body>...</ac:structured-macro>
  const macroRe = /<ac:plain-text-body>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/ac:plain-text-body>/gi;
  // Plain HTML: <pre><code>...</code></pre> or <pre>...</pre>
  const preCodeRe = /<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi;
  const preRe = /<pre\b[^>]*>([\s\S]*?)<\/pre>/gi;
  // Inline code, <code>...</code> not inside <pre>
  const codeRe = /<code\b[^>]*>([\s\S]*?)<\/code>/gi;

  let m: RegExpExecArray | null;
  while ((m = macroRe.exec(html)) !== null) {
    const t = (m[1] ?? "").trim();
    if (t) out.push(t);
  }
  // Track <pre>...</pre> ranges so we don't double-count <code> blocks inside them.
  const preRanges: Array<[number, number]> = [];
  while ((m = preCodeRe.exec(html)) !== null) {
    const t = stripTags(m[1] ?? "").trim();
    if (t) out.push(t);
    preRanges.push([m.index, m.index + m[0].length]);
  }
  while ((m = preRe.exec(html)) !== null) {
    if (preRanges.some(([s, e]) => m!.index >= s && m!.index < e)) continue;
    const t = stripTags(m[1] ?? "").trim();
    if (t) out.push(t);
    preRanges.push([m.index, m.index + m[0].length]);
  }
  while ((m = codeRe.exec(html)) !== null) {
    if (preRanges.some(([s, e]) => m!.index >= s && m!.index < e)) continue;
    const t = stripTags(m[1] ?? "").trim();
    if (t) out.push(t);
  }
  return out;
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
}

function uniqueSorted(arr: string[]): string[] {
  return [...new Set(arr)].sort();
}

function hash16(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, HASH_PREFIX_LEN);
}

// P2.3 — diff two structural fingerprints. The result drives
// DocInRepoChangeSignal: a reviewer sees exactly which structural elements
// (headings, links, code blocks) appeared or disappeared, without ever
// seeing prose. Set semantics — order changes are NOT detected (a future
// version could add an "ordering" delta if reviewers ask for it).
export interface FingerprintDiff {
  headingsAdded: string[];
  headingsRemoved: string[];
  linksAdded: string[];
  linksRemoved: string[];
  codeBlocksAdded: number;
  codeBlocksRemoved: number;
}

export function diffStructuralFingerprints(
  before: StructuralFingerprint | null,
  after: StructuralFingerprint | null,
): FingerprintDiff {
  const beforeHeadings = new Set(before?.headings ?? []);
  const afterHeadings = new Set(after?.headings ?? []);
  const beforeLinks = new Set(before?.linkUrls ?? []);
  const afterLinks = new Set(after?.linkUrls ?? []);
  const beforeCode = new Set(before?.codeBlockHashes ?? []);
  const afterCode = new Set(after?.codeBlockHashes ?? []);

  return {
    headingsAdded: [...afterHeadings].filter((h) => !beforeHeadings.has(h)),
    headingsRemoved: [...beforeHeadings].filter((h) => !afterHeadings.has(h)),
    linksAdded: [...afterLinks].filter((l) => !beforeLinks.has(l)),
    linksRemoved: [...beforeLinks].filter((l) => !afterLinks.has(l)),
    codeBlocksAdded: [...afterCode].filter((c) => !beforeCode.has(c)).length,
    codeBlocksRemoved: [...beforeCode].filter((c) => !afterCode.has(c)).length,
  };
}

/** Returns true when the diff contains any change; false when both sides
 *  are structurally identical (or both empty). */
export function fingerprintDiffIsEmpty(d: FingerprintDiff): boolean {
  return (
    d.headingsAdded.length === 0 &&
    d.headingsRemoved.length === 0 &&
    d.linksAdded.length === 0 &&
    d.linksRemoved.length === 0 &&
    d.codeBlocksAdded === 0 &&
    d.codeBlocksRemoved === 0
  );
}
