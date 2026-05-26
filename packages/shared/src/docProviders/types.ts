// ADR-001 — DocProvider abstraction. Doc platforms (Confluence today,
// Notion / GDocs / GitBook / AntAtlas-native later) are rendering
// targets. AntAtlas DB is the source of truth for attribution; every
// provider must render the AttributionFooter alongside the proposal
// body so a human visiting the doc can see who approved it.

export type DocProviderName =
  | "confluence"
  | "notion"
  | "gdocs"
  | "gitbook"
  | "antatlas-native";

/** Rendered as a trailing block on every approved write. Provider
 *  implementations translate this struct into provider-native syntax
 *  (XHTML for Confluence, Markdown for Notion/GitBook, etc.). */
export interface AttributionFooter {
  approverDisplayName: string;
  approverClerkUserId: string;
  approvedAt: Date;
  /** Back-link to the proposal in AntAtlas. */
  antatlasProposalUrl: string;
}

export interface DocProviderAuth {
  orgId: string;
  /** Provider-native auth blob (OAuth token + cloudId for Confluence,
   *  API key for GitBook, OAuth for Notion, etc.). Encrypted at rest on
   *  the per-provider Connection table. */
  credentials: unknown;
}

export interface DocContent {
  body: string;
  version: number;
  title: string;
  lastModified: Date | null;
  pageStatus: "current" | "archived" | "trashed";
}

export type WriteResult =
  | { kind: "ok"; newVersion: number; webUrl: string }
  | { kind: "version-conflict"; observedVersion: number }
  | { kind: "target-deleted" }
  | { kind: "target-state-blocked"; reason: string; detail?: string }
  | { kind: "auth-failed"; statusCode: number }
  | { kind: "rate-limited" }
  | { kind: "validation-failed"; statusCode: number; body: string };

export interface DocProvider {
  readonly name: DocProviderName;

  /** Read current content + version. Optimistic-concurrency token is
   *  `version` — write callers pass it back as `expectedVersion`. */
  getContent(docId: string, auth: DocProviderAuth): Promise<DocContent>;

  /** Write a new version. Body MUST already include the rendered
   *  AttributionFooter (use `renderAttributionFooter` from the same
   *  module). Provider performs the network write + version bump. */
  write(args: {
    docId: string;
    body: string;
    expectedVersion?: number;
    auth: DocProviderAuth;
  }): Promise<WriteResult>;

  /** Canonical "Open in <provider>" URL for the doc. */
  getDocUrl(docId: string, auth: DocProviderAuth): string;
}
