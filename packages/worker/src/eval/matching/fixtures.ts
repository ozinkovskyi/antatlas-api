import type { EngineSignal, EngineStatus } from "@antatlas/shared";

// Curated cases for the match decision engine. Each fixture is a small,
// independent input → expected-status assertion. The set is intentionally
// hand-labeled rather than DB-sourced so it survives schema and seed-data
// churn; add real-org snapshots over time as confidence grows.
//
// Weight convention: 0–1 per signal. Score per target is
//   sum(weight * 100 * TYPE_FACTOR[type])
// capped at 100. LLM signals carry factor 0.5; everything deterministic is 1.0.
// AUTO_LINKED_THRESHOLD = 70, NEEDS_REVIEW_THRESHOLD = 40, CONFLICT_GAP = 15.

export interface MatchFixture {
  name: string;
  description: string;
  signals: EngineSignal[];
  expectedStatus: EngineStatus;
  expectedPrimaryRepoId?: string;
}

export const fixtures: MatchFixture[] = [
  {
    name: "deterministic-trio → auto_linked",
    description: "Three strong deterministic signals — caps at 100, well past 70.",
    signals: [
      { type: "repo_name", weight: 0.5, repoId: "r1" },
      { type: "file_path", weight: 0.5, repoId: "r1" },
      { type: "codeowners", weight: 0.5, repoId: "r1" },
    ],
    expectedStatus: "auto_linked",
    expectedPrimaryRepoId: "r1",
  },
  {
    name: "single weight 0.5 deterministic → needs_review",
    description: "One signal at 50 — lands in the 40–69 gray band.",
    signals: [{ type: "repo_name", weight: 0.5, repoId: "r1" }],
    expectedStatus: "needs_review",
  },
  {
    name: "LLM-only → needs_review (LLM cannot auto-link)",
    description:
      "Single LLM signal at full weight scores 50 (LLM_FACTOR=0.5). The allLLM guard would block auto_link even if it crossed 70.",
    signals: [{ type: "llm_semantic_support", weight: 1.0, repoId: "r1" }],
    expectedStatus: "needs_review",
  },
  {
    name: "conflict close gap → needs_review",
    description:
      "Two repos within CONFLICT_GAP (15) — neither auto-links even if top score ≥ 70.",
    signals: [
      { type: "repo_name", weight: 0.8, repoId: "r1" },
      { type: "repo_name", weight: 0.75, repoId: "r2" },
    ],
    expectedStatus: "needs_review",
  },
  {
    name: "no signals → unmapped",
    description: "Empty signal set must produce unmapped with score 0.",
    signals: [],
    expectedStatus: "unmapped",
  },
  {
    name: "below NEEDS_REVIEW_THRESHOLD → unmapped",
    description: "Two weak signals summing to 30 — engine declines to surface.",
    signals: [
      { type: "doc_link", weight: 0.15, repoId: "r1" },
      { type: "package_name", weight: 0.15, repoId: "r1" },
    ],
    expectedStatus: "unmapped",
  },
  {
    name: "manual_override → auto_linked",
    description: "A human-set manual_override at strength is enough to auto-link.",
    signals: [{ type: "manual_override", weight: 1.0, repoId: "r1" }],
    expectedStatus: "auto_linked",
    expectedPrimaryRepoId: "r1",
  },
  {
    name: "deterministic + LLM corroboration → auto_linked",
    description: "Deterministic signals cross 70; LLM signal adds noise but doesn't poison.",
    signals: [
      { type: "repo_name", weight: 0.5, repoId: "r1" },
      { type: "spec_endpoint", weight: 0.4, repoId: "r1" },
      { type: "llm_semantic_support", weight: 1.0, repoId: "r1" },
    ],
    expectedStatus: "auto_linked",
    expectedPrimaryRepoId: "r1",
  },
  {
    name: "spec-only match → auto_linked on specId",
    description: "Strong signals carry specId rather than repoId — engine routes via spec aggregation.",
    signals: [
      { type: "spec_endpoint", weight: 0.5, specId: "s1" },
      { type: "spec_schema", weight: 0.4, specId: "s1" },
    ],
    expectedStatus: "auto_linked",
  },
  {
    name: "two repos, decisive winner → auto_linked top",
    description: "Top repo crosses 70, runner-up more than CONFLICT_GAP behind → top auto_links cleanly.",
    signals: [
      { type: "repo_name", weight: 0.5, repoId: "r1" },
      { type: "file_path", weight: 0.5, repoId: "r1" },
      { type: "doc_link", weight: 0.2, repoId: "r2" },
    ],
    expectedStatus: "auto_linked",
    expectedPrimaryRepoId: "r1",
  },
];
