// Pure signal collector: builds MatchSignal-shaped evidence from a doc's content
// against a known set of repositories. No Prisma, no I/O — fully unit-testable.
//
// LLM contract: the LLM may ONLY produce `llm_semantic_support` signals.
// Its raw confidence is captured as the signal weight, never as final match score.

import type { EngineSignal, SignalForPersistence } from "@antatlas/shared";

const GITHUB_URL_RE = /github\.com\/[\w-]+\/([\w.-]+)(?:\/(?:blob|tree|raw)\/[\w-]+\/([\w./%-]+))?/g;
const FILE_PATH_RE = /\b((?:src|lib|pkg|app|packages?|services?|cmd|internal)\/[\w./%-]+\.\w{2,6})\b/g;
const CODEOWNERS_RE = /@([\w-]+)\/([\w-]+)/g;

const LLM_WEIGHT_CAP = 0.7;

export interface CollectInput {
  pageTitle: string;
  pageContent: string;
  spaceKey: string;
  repos: ReadonlyArray<{
    id: string;
    name: string;
    fullName: string;
    files: ReadonlyArray<{ id: string; path: string }>;
  }>;
}

// Re-exported from @antatlas/shared so existing call sites keep working.
export type { SignalForPersistence };

export interface LLMLink {
  repoName: string;
  filePaths: string[];
  confidence: number;
}

// ── Spec signal collection (N1) ────────────────────────────────────────
//
// A spec contributes signals when a doc's content mentions one of its
// extracted symbols (endpoint paths, component schemas, operationIds).
// Each match emits a signal carrying specId; the engine then attributes it
// to a spec target via the same target-bucketing logic it uses for repos.
//
// Weights are deliberately tiered:
//   spec_endpoint  → 0.95 (path strings are extremely specific)
//   operation_id   → 0.95 (identifiers are typed, rarely accidental)
//   spec_schema    → 0.6  (schema names like "User" are easy to false-match)

export interface SpecForCollect {
  id: string;
  title: string | null;
  endpoints: ReadonlyArray<string>;
  schemas: ReadonlyArray<string>;
  operationIds: ReadonlyArray<string>;
}

const MIN_SCHEMA_NAME_LEN = 3;

export function collectSpecSignals(
  pageContent: string,
  specs: ReadonlyArray<SpecForCollect>,
): SignalForPersistence[] {
  if (!pageContent || specs.length === 0) return [];
  const signals: SignalForPersistence[] = [];

  for (const spec of specs) {
    // Endpoints: literal path match. Boundaries enforced by leading whitespace
    // / quote / backtick / opening paren / start-of-string and trailing
    // whitespace / quote / paren / end-of-string. This avoids matching paths
    // that appear inside longer URLs (`/users` shouldn't fire on `/users-old`).
    const seenEndpoints = new Set<string>();
    for (const path of spec.endpoints) {
      if (path.length < 2) continue;
      const idx = findBounded(pageContent, path);
      if (idx === -1 || seenEndpoints.has(path)) continue;
      seenEndpoints.add(path);
      signals.push({
        type: "spec_endpoint",
        source: "regex",
        value: path,
        weight: 0.95,
        specId: spec.id,
        evidenceText: snippet(pageContent, idx, path.length),
        evidenceLocation: `content:offset ${idx}-${idx + path.length}`,
      });
    }

    const seenOpIds = new Set<string>();
    for (const opId of spec.operationIds) {
      if (opId.length < 3) continue;
      const idx = findBounded(pageContent, opId);
      if (idx === -1 || seenOpIds.has(opId)) continue;
      seenOpIds.add(opId);
      signals.push({
        type: "operation_id",
        source: "regex",
        value: opId,
        weight: 0.95,
        specId: spec.id,
        evidenceText: snippet(pageContent, idx, opId.length),
        evidenceLocation: `content:offset ${idx}-${idx + opId.length}`,
      });
    }

    const seenSchemas = new Set<string>();
    for (const schema of spec.schemas) {
      // Skip short or generic names — "User"/"Order" overmatch in prose. We
      // require length ≥ 3 and at least one uppercase letter to bias toward
      // PascalCase schema identifiers.
      if (schema.length < MIN_SCHEMA_NAME_LEN) continue;
      if (!/[A-Z]/.test(schema)) continue;
      const idx = findBounded(pageContent, schema);
      if (idx === -1 || seenSchemas.has(schema)) continue;
      seenSchemas.add(schema);
      signals.push({
        type: "spec_schema",
        source: "regex",
        value: schema,
        weight: 0.6,
        specId: spec.id,
        evidenceText: snippet(pageContent, idx, schema.length),
        evidenceLocation: `content:offset ${idx}-${idx + schema.length}`,
      });
    }
  }

  return signals;
}

// Match `needle` in `haystack` only when surrounded by non-identifier chars.
// Returns the offset of the first hit, or -1.
function findBounded(haystack: string, needle: string): number {
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return -1;
    const before = idx === 0 ? "" : haystack[idx - 1] ?? "";
    const after = haystack[idx + needle.length] ?? "";
    const isWordChar = (c: string) => /[A-Za-z0-9_]/.test(c);
    const startOk = !isWordChar(before);
    const endOk = !isWordChar(after);
    if (startOk && endOk) return idx;
    from = idx + 1;
  }
  return -1;
}

export function collectDeterministicSignals(input: CollectInput): SignalForPersistence[] {
  const { pageTitle, pageContent, spaceKey, repos } = input;
  const signals: SignalForPersistence[] = [];
  const repoByName = new Map(repos.map((r) => [r.name, r]));

  let m: RegExpExecArray | null;
  const ghRegex = new RegExp(GITHUB_URL_RE.source, GITHUB_URL_RE.flags);
  while ((m = ghRegex.exec(pageContent)) !== null) {
    const repoName = m[1];
    const repo = repoByName.get(repoName ?? "");
    if (!repo) continue;
    signals.push({
      type: "repo_url",
      source: "regex",
      value: m[0],
      weight: 1.0,
      repoId: repo.id,
      evidenceText: snippet(pageContent, m.index, m[0].length),
      evidenceLocation: `content:offset ${m.index}-${m.index + m[0].length}`,
    });
  }

  const pathRegex = new RegExp(FILE_PATH_RE.source, FILE_PATH_RE.flags);
  while ((m = pathRegex.exec(pageContent)) !== null) {
    const filePath = m[1]!;
    for (const repo of repos) {
      if (repo.files.some((f) => f.path === filePath)) {
        signals.push({
          type: "file_path",
          source: "regex",
          value: filePath,
          weight: 0.9,
          repoId: repo.id,
          evidenceText: snippet(pageContent, m.index, m[0].length),
          evidenceLocation: `content:offset ${m.index}-${m.index + m[0].length}`,
        });
      }
    }
  }

  const titleWords = pageTitle.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
  const seenTitleRepos = new Set<string>();
  for (const word of titleWords) {
    const repo = repoByName.get(word) ?? repos.find((r) => r.fullName === word);
    if (!repo || seenTitleRepos.has(repo.id)) continue;
    seenTitleRepos.add(repo.id);
    signals.push({
      type: "repo_name",
      source: "regex",
      value: word,
      weight: 0.6,
      repoId: repo.id,
      evidenceText: pageTitle,
      evidenceLocation: "title",
    });
  }

  const sk = spaceKey.toLowerCase();
  const seenSpaceRepos = new Set<string>();
  for (const repo of repos) {
    if (!spaceKeyAlignsWithRepo(sk, repo.name)) continue;
    if (seenSpaceRepos.has(repo.id)) continue;
    seenSpaceRepos.add(repo.id);
    signals.push({
      type: "service_name",
      source: "regex",
      value: sk,
      weight: 0.5,
      repoId: repo.id,
      evidenceText: `space key=${sk}`,
      evidenceLocation: "space",
    });
  }

  const ownerRegex = new RegExp(CODEOWNERS_RE.source, CODEOWNERS_RE.flags);
  const seenOwnerRepos = new Set<string>();
  while ((m = ownerRegex.exec(pageContent)) !== null) {
    const team = m[2]!.toLowerCase();
    for (const repo of repos) {
      if (seenOwnerRepos.has(repo.id)) continue;
      const lname = repo.name.toLowerCase();
      if (lname === team || lname.includes(team) || team.includes(lname)) {
        seenOwnerRepos.add(repo.id);
        signals.push({
          type: "codeowners",
          source: "regex",
          value: m[0],
          weight: 0.7,
          repoId: repo.id,
          evidenceText: snippet(pageContent, m.index, m[0].length),
          evidenceLocation: `content:offset ${m.index}-${m.index + m[0].length}`,
        });
      }
    }
  }

  return signals;
}

export interface LlmLinkResult {
  signals: SignalForPersistence[];
  droppedRepoNames: string[];
}

export function llmLinksToSignals(
  links: ReadonlyArray<LLMLink>,
  repos: ReadonlyArray<{ id: string; name: string }>,
): SignalForPersistence[] {
  return llmLinksToSignalsWithDrops(links, repos).signals;
}

export function llmLinksToSignalsWithDrops(
  links: ReadonlyArray<LLMLink>,
  repos: ReadonlyArray<{ id: string; name: string }>,
): LlmLinkResult {
  const repoByName = new Map(repos.map((r) => [r.name, r]));
  const signals: SignalForPersistence[] = [];
  const droppedRepoNames: string[] = [];

  for (const link of links) {
    const repo = repoByName.get(link.repoName);
    if (!repo) {
      droppedRepoNames.push(link.repoName);
      continue;
    }
    const weight = clamp(link.confidence, 0, LLM_WEIGHT_CAP);
    const evidenceText =
      link.filePaths.length > 0
        ? `LLM inferred files: ${link.filePaths.join(", ")}`
        : `LLM inferred repo: ${link.repoName}`;
    signals.push({
      type: "llm_semantic_support",
      source: "llm",
      value: link.repoName,
      weight,
      repoId: repo.id,
      evidenceText,
      evidenceLocation: "llm-response",
    });
  }
  return { signals, droppedRepoNames };
}

// Stricter than the previous 4-char-prefix overlap: normalize both sides to
// alphanumeric-only lowercase, then require that the shorter string is a prefix
// of the longer (≥3 chars). This still fires "API"↔"api-gateway" and
// "PAY"↔"payments" but no longer false-positives on coincidental 4-char
// overlaps like "API-platform" space ↔ "api-gateway" repo.
export function spaceKeyAlignsWithRepo(spaceKey: string, repoName: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const a = norm(spaceKey);
  const b = norm(repoName);
  if (a.length < 3 || b.length < 3) return false;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return longer.startsWith(shorter);
}

function snippet(text: string, idx: number, len: number, pad = 30): string {
  const start = Math.max(0, idx - pad);
  const end = Math.min(text.length, idx + len + pad);
  return text.slice(start, end);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}
