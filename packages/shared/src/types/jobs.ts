export interface IngestReposPayload {
  orgId: string;
  installationId: number;
  syncJobId?: string;
  /** Internal Repository.id[] — used by the per-repo "Re-sync" button. */
  repoIds?: string[];
  /** GitHub-side numeric repo ids (as strings — BigInt doesn't JSON-serialize)
   *  for repos that don't yet exist in the DB. Used by the "added new repos
   *  on GitHub, sync just those" flow so the ingestion doesn't re-walk every
   *  already-synced repo. Either filter or both can be set; the worker
   *  intersects the listRepos output with whichever filters are present. */
  githubRepoIds?: string[];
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
  // Twin of LinkDocsToCodePayload.advanceSyncStage — when true, even an
  // incremental compute (pageIds filtered) writes syncStage="done" on
  // success so the dashboard's refresh spinner clears. Forwarded by
  // linkDocsToCode when it receives advanceSyncStage from ingest.
  advanceSyncStage?: boolean;
}

// F3 (B2) — drafter trigger payload. Just the proposal id; the drafter
// re-loads everything it needs (proposal, match, docSource, settings,
// evidence). orgId is included for the org-lock dispatcher; the drafter
// re-derives it from the proposal but the lock needs it without DB I/O.
export interface GenerateDocUpdateDraftPayload {
  orgId: string;
  proposalId: string;
}

// F3 (F1) — write-back job payload. Enqueued by POST /:id/approve when
// the writeback env flag is on. The worker reloads proposal/match/connection
// from the DB; orgId is included for the org-lock dispatcher.
export interface WriteProposalDraftToConfluencePayload {
  orgId: string;
  proposalId: string;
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

// P1.2b — push-webhook payload after the API trims it to the minimum
// the worker needs. NO content, NO diff, NO full commit message body —
// only metadata + path lists, which feed RepoChangeEvent + (in P1.2c)
// ChangedFileSignal classification. P2.8 adds `commitKind`: the parsed
// conventional-commit type from the message HEADLINE only (no body).
export interface PushCommit {
  sha: string;
  parentSha: string | null;
  authorLogin: string | null;
  // Git author name from the underlying commit. Always present in
  // well-formed pushes (it's part of the git data itself); kept as
  // fallback when authorLogin can't be resolved by GitHub.
  authorName: string | null;
  authoredAt: string;            // ISO 8601 from GitHub
  /** P2.8 — conventional-commit kind parsed from the message headline.
   *  `null` when unparseable. */
  commitKind: CommitKind | null;
  /** S1.1 — commit-message headline (first line, ≤200 chars). The body
   *  is never sent across the queue; only the trimmed headline. `null`
   *  when the inbound payload had no message. */
  commitHeadline: string | null;
  addedPaths: string[];
  removedPaths: string[];
  modifiedPaths: string[];
}

// P2.8 — known conventional-commit kinds. The shared default downweight
// list (refactor, chore, style, build, ci) reduces a commit's weight
// relative to its file-category default; everything else passes through.
export type CommitKind =
  | "feat"
  | "fix"
  | "refactor"
  | "chore"
  | "docs"
  | "style"
  | "test"
  | "build"
  | "ci"
  | "perf"
  | "revert"
  | "other";

export interface ProcessPushEventPayload {
  orgId: string;
  repoId: string;
  ref: string;                   // e.g. "refs/heads/main"
  beforeSha: string | null;      // null on branch creation
  afterSha: string;              // head commit sha
  commits: PushCommit[];
}

// P1.2c — classifyChange consumes a flat list of (path, kind) for one
// RepoChangeEvent and writes one ChangedFileSignal per path. Pure I/O-free
// classification; no GitHub API calls.
export type ChangePathKind = "added" | "removed" | "modified" | "renamed";

export interface ClassifyChangePayload {
  orgId: string;
  eventId: string;
  paths: Array<{ path: string; changeKind: ChangePathKind }>;
}

// P1.3a — extractSpecDiff (P1.3b) consumes this to fetch a spec at two
// commits, diff them, and persist normalized SpecChangeSignal rows.
// `specPath` is repo-relative (e.g. "openapi.yaml"). The job runs through
// withEphemeralFetch — raw spec content lives only inside the job frame.
export interface ExtractSpecDiffPayload {
  orgId: string;
  repoId: string;
  eventId: string;
  specPath: string;
  beforeSha: string | null;     // null = first time we see this spec; treat as all-additions
  afterSha: string;
}

// P2.3 — extractDocInRepoDiff consumes this to fetch a doc-in-repo file
// (README.md, docs/**) at parent and head SHAs, run the structural-
// fingerprint diff, and persist a DocInRepoChangeSignal row. Raw markdown
// lives only inside the withEphemeralFetch processor closure.
export interface ExtractDocInRepoDiffPayload {
  orgId: string;
  repoId: string;
  eventId: string;
  filePath: string;
  beforeSha: string | null;     // null when the file was added in this commit
  afterSha: string;             // null is not allowed — a removed file is signaled via changeKind alone
  changeKind: ChangePathKind;
}

export interface LinkDocsToCodePayload {
  orgId: string;
  pageIds?: string[];
  // When true, this link is part of an org-wide refresh (typically
  // dispatched by ingestConfluence after Phase 3 with an incremental
  // pageIds filter). Even though pageIds is set, the syncStage must
  // still advance to "computing"/"done" so the dashboard's "Refreshing…"
  // spinner clears. Defaults false — preserves the existing side-channel
  // semantic where pageIds alone meant "do not touch syncStage" (used by
  // webhook page-edit and processConfluencePageEvent flows).
  advanceSyncStage?: boolean;
}

// P2.2 — webhook event from Confluence telling us a page changed. Trimmed
// at the route boundary to the minimum we need; raw webhook body is
// discarded. The worker re-fetches the page through withEphemeralFetch
// to recompute the fingerprint + hash.
export type ConfluencePageEventType =
  | "page_created"
  | "page_updated"
  | "page_removed"
  | "page_archived"
  | "page_restored"
  | "page_trashed";

export interface ProcessConfluencePageEventPayload {
  orgId: string;
  /** Atlassian's page id (string), not our internal ConfluencePage.id. */
  confluencePageId: string;
  eventType: ConfluencePageEventType;
  /** Atlassian timestamp (ms epoch) for ordering / dedup. */
  occurredAt: number;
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
