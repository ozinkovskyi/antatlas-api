import type { FreshnessScore } from "../constants.js";

// ---- Freshness ----

export interface FreshnessSummaryResponse {
  fresh: number;
  drifting: number;
  stale: number;
  dead: number;
}

export interface FreshnessPageItem {
  pageId: string;
  pageTitle: string;
  score: FreshnessScore;
  staleDays: number;
  spaceKey: string;
  docLastUpdatedAt: string | null;
  codeLastChangedAt: string | null;
  computedAt: string;
}

export interface FreshnessPageDetail extends FreshnessPageItem {
  changeSummary: string | null;
  relatedCommits: RelatedCommit[] | null;
}

export interface RelatedCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
  repoName: string;
}

// ---- Architecture ----

export interface ArchitectureNode {
  id: string;
  name: string;
  repoId: string | null;
  basePath: string | null;
  fileCount: number;
  healthScore: string | null;
  metadata: Record<string, unknown> | null;
}

export interface ArchitectureEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  edgeType: string;
  weight: number;
}

export interface ArchitectureResponse {
  nodes: ArchitectureNode[];
  edges: ArchitectureEdge[];
}

// ---- Trails ----

export interface TrailEventItem {
  id: string;
  prNumber: number;
  prTitle: string;
  prAuthor: string;
  prMergedAt: string;
  blastRadius: number;
  repoFullName: string;
  affectedServices: Array<{ name: string; fileCount: number }>;
  affectedDocs: Array<{
    pageId: string;
    title: string;
    previousScore: string;
    newScore: string;
  }>;
}

// ---- Pagination ----

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}
