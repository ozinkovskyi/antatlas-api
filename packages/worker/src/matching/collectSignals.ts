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
    const lname = repo.name.toLowerCase();
    if (lname.includes(sk) || sk.includes(lname.substring(0, 4))) {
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

function snippet(text: string, idx: number, len: number, pad = 30): string {
  const start = Math.max(0, idx - pad);
  const end = Math.min(text.length, idx + len + pad);
  return text.slice(start, end);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}
