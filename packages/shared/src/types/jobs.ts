export interface IngestReposPayload {
  orgId: string;
  installationId: number;
  syncJobId?: string;
  repoIds?: string[];
}

export interface IngestConfluencePayload {
  orgId: string;
}

export interface ExtractDependenciesPayload {
  orgId: string;
}

export interface ComputeFreshnessPayload {
  orgId: string;
  pageIds?: string[]; // if undefined, compute for all pages in org
}

export interface ProcessPRWebhookPayload {
  orgId: string;
  repoId: string;
  prNumber: number;
  prTitle: string;
  prAuthor: string;
  mergedAt: string;
  changedFiles: Array<{
    filename: string;
    additions: number;
    deletions: number;
  }>;
}

export interface LinkDocsToCodePayload {
  orgId: string;
  pageIds?: string[];
}

export interface BuildArchitecturePayload {
  orgId: string;
}

export interface SendSlackAlertPayload {
  orgId: string;
  pageId: string;
  previousScore: string;
  newScore: string;
  prNumber: number;
  prTitle: string;
}

export interface GenerateDocsPayload {
  orgId: string;
  spaceId: string;
  parentPageId?: string;
  serviceNodeIds?: string[];
  dryRun?: boolean;
}
