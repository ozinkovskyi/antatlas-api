import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// P3.D.1 — schema-level trust invariant.
//
// Complement to noUnauditedFetch (which guards code paths). This test
// guards COLUMN NAMES: any new column whose name suggests it stores
// raw customer content (content, body, raw, diff, patch, snippet)
// must be reviewed and explicitly allow-listed here.
//
// The guard is deliberately conservative — false positives are easy
// to fix (add an entry below with the reviewer's name + reason) and
// the cost of a false negative (full source bodies stored in a JSON
// column under an innocent-looking name) is exactly the trust
// failure the redesign exists to prevent.

const FORBIDDEN_PATTERN = /(content|body|raw|diff|patch|snippet)/i;

// Each entry: { model, column, reason }. New entries require the
// reviewer to certify that the column does NOT store raw customer
// content. "Hash" suffix is a strong signal; "Json normalized
// fragment" is acceptable when the writer-side caps the size.
const ALLOW_LIST: ReadonlyArray<{ model: string; column: string; reason: string }> = [
  // contentHash columns — sha256 of the body, not the body itself.
  { model: "ConfluencePage", column: "contentHash", reason: "P2.1 — hash of the page body, not the body" },
  { model: "File", column: "contentHash", reason: "hash of file body, not the body" },
  { model: "Spec", column: "contentHash", reason: "hash of spec text, not the spec" },
  { model: "DocSource", column: "contentHash", reason: "hash mirrored from ConfluencePage" },
  // Win #13 — sha256 of the page body at last linkDocsToCode run. Used as a
  // cheap "skip if unchanged" gate to avoid re-running the LLM linker on pages
  // whose content has not moved since the last link. Hash, not content.
  { model: "ConfluencePage", column: "lastLinkedAtContentHash",
    reason: "Win #13 — sha256(body) used as a re-link skip gate; hash, not body" },
  // Single import statement string captured by extractDependencies — narrow
  // source snippet, not body. Reviewed 2026-05-02 as part of P3.D.1.
  // If a future change widens this to include surrounding code, drop the
  // entry and the test will block the regression.
  { model: "Dependency", column: "rawImportPath", reason: "single `import …` statement string, not file body" },
  // F3 (A1) — AI-drafted proposed update body. XHTML storage format,
  // produced by generateDocUpdateDraft (worker job) from:
  //   • the current Confluence page body (transmitted to Claude ONLY when
  //     OrganizationSettings.docBodyToLLM=true — see memo
  //     project_impact_feature_system_design.md §2 for the trust-gate matrix)
  //   • RepoChangeEvent/SpecChangeSignal evidence metadata
  // Cap 100KB enforced at the writer (proposalDrafterUtils.validateDraftBody);
  // bodies that would exceed the cap cause the drafter to abstain rather
  // than truncate. Cleared by the 90-day post-close retention sweep
  // (RetentionSweepRun). This is the body the user reviews via the diff
  // view and that the F3b worker PUTs to Confluence as a draft revision.
  // If a future change widens this to allow >100KB or removes the consent
  // gate, drop the entry and the test will block the regression.
  { model: "DocUpdateProposal", column: "draftBody",
    reason: "F3 drafter output — XHTML body, ≤100KB at writer, gated on OrganizationSettings.docBodyToLLM=true, 90-day retention post-close" },
  // F3 (A1) — sha256 of draftBody, used for cheap change detection on the
  // wire (avoid re-fetching draftBody when the hash is unchanged). Not the
  // body itself. Matches the existing contentHash pattern.
  { model: "DocUpdateProposal", column: "draftBodyHash",
    reason: "F3 — sha256(draftBody), not the body itself; same pattern as ConfluencePage.contentHash" },
  // F3 (A1) — boolean consent flag for transmitting full doc bodies to
  // Claude (used only by the drafter). The "body" substring matches the
  // forbidden pattern only because the consent's data class IS body
  // transmission — the column itself is a single boolean, not content.
  // Allow-listing here documents the consent surface name.
  { model: "OrganizationSettings", column: "docBodyToLLM",
    reason: "F3 — Boolean consent flag governing body-to-LLM transmission; the column itself stores no body content" },
  // K3 (Post-F3 sprint) — per-org override for the drafter's max body
  // size in bytes. Int column, not content. Allow-listed because the
  // column name contains "Body" → matches the forbidden regex; the value
  // itself is a numeric cap (default 100K, bound 10K-500K at the API).
  { model: "OrganizationSettings", column: "drafterMaxBodyBytes",
    reason: "K3 — Int max-bytes cap for the drafter's input body; stores no body content" },
  // T1 (Post-F3 follow-up) — operator-only diagnostic toggle. Boolean
  // column, not content. Matches the forbidden regex because the name
  // includes "Raw"; the column itself controls whether the drafter
  // *logs* a bounded slice of Claude's raw response on validator-fail.
  // The log line is bounded to ~400 chars; no content is persisted in
  // the DB by this column.
  { model: "OrganizationSettings", column: "drafterDebugLogRawOnFailure",
    reason: "T1 — Boolean opt-in for logging a bounded slice of Claude's raw response on validator-fail; stores no content in the DB" },
];

// L1 (Post-F3 sprint) — `DocSource.allowMacroStrip` (Boolean) and
// `DocUpdateProposal.draftStrippedMacros` (Boolean) are NOT allow-listed
// because their names don't match the forbidden regex. They're documented
// in the schema with full reviewer rationale.

const SCHEMA_PATH = join(__dirname, "..", "..", "prisma", "schema.prisma");

interface SchemaColumn {
  model: string;
  column: string;
}

function parseSchemaColumns(text: string): SchemaColumn[] {
  const out: SchemaColumn[] = [];
  let currentModel: string | null = null;

  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();   // strip line comments
    if (!line) continue;

    const modelMatch = /^model\s+(\w+)\s*\{/.exec(line);
    if (modelMatch) {
      currentModel = modelMatch[1]!;
      continue;
    }
    if (line.startsWith("}")) {
      currentModel = null;
      continue;
    }
    if (!currentModel) continue;

    // Skip block-attribute lines (`@@unique`, `@@index`, `@@map`, …).
    if (line.startsWith("@@")) continue;

    // Column lines look like:  fieldName  TypeOrRelation [...]
    // We want the first whitespace-separated identifier.
    const colMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+/.exec(line);
    if (!colMatch) continue;
    const column = colMatch[1]!;

    // Relation lines (e.g. `org Organization @relation(...)`) match the
    // shape too; we keep them — they're not data columns but the regex
    // pattern won't trigger on them either. Filtering them adds noise
    // without value.
    out.push({ model: currentModel, column });
  }

  return out;
}

describe("schema trust gate: no forbidden column names (P3.D.1)", () => {
  it("every column matching /(content|body|raw|diff|patch|snippet)/i is on the allow-list with a reason", () => {
    const schema = readFileSync(SCHEMA_PATH, "utf8");
    const columns = parseSchemaColumns(schema);
    expect(columns.length).toBeGreaterThan(0); // sanity: parser found something

    const allowKeys = new Set(ALLOW_LIST.map((e) => `${e.model}.${e.column}`));
    const offenders: SchemaColumn[] = [];
    for (const c of columns) {
      if (FORBIDDEN_PATTERN.test(c.column)) {
        if (!allowKeys.has(`${c.model}.${c.column}`)) {
          offenders.push(c);
        }
      }
    }

    if (offenders.length > 0) {
      const msg = offenders.map((o) => `  ${o.model}.${o.column}`).join("\n");
      throw new Error(
        `Schema column(s) match the forbidden trust pattern and are not allow-listed:\n${msg}\n\n` +
          `If the column does NOT store raw customer content, add it to ALLOW_LIST in ` +
          `packages/shared/src/__tests__/schemaForbiddenColumns.test.ts with a reviewer reason.`,
      );
    }
    expect(offenders).toEqual([]);
  });

  it("the allow-list itself is sane — every entry references a column that actually exists in the schema", () => {
    // Catches stale allow-list entries left behind after a column rename
    // or removal — the entry would silently mask a future re-introduction
    // of the same column without review.
    const schema = readFileSync(SCHEMA_PATH, "utf8");
    const columns = parseSchemaColumns(schema);
    const present = new Set(columns.map((c) => `${c.model}.${c.column}`));
    const stale: string[] = [];
    for (const e of ALLOW_LIST) {
      const key = `${e.model}.${e.column}`;
      if (!present.has(key)) stale.push(key);
    }
    expect(stale).toEqual([]);
  });

  it("the parser actually picks up our existing trust-relevant columns (parser sanity check)", () => {
    const schema = readFileSync(SCHEMA_PATH, "utf8");
    const columns = parseSchemaColumns(schema);
    const keys = new Set(columns.map((c) => `${c.model}.${c.column}`));
    // Spot-check a few fields the parser MUST find. If any of these
    // disappear silently, both the trust test and this test would fail
    // simultaneously — by design.
    expect(keys.has("ConfluencePage.contentHash")).toBe(true);
    expect(keys.has("ConfluencePage.structuralFingerprint")).toBe(true);
    expect(keys.has("RepoChangeEvent.commitSha")).toBe(true);
    expect(keys.has("SourceFetchAudit.fetchedAt")).toBe(true);
  });
});
