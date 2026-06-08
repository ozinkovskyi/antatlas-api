// ATL-016 — GitHubInstallationPayload / GitHubInstallationRepositoriesPayload /
// GitHubPullRequestPayload moved to schemas/webhooks/githubWebhook.schema.ts
// as Zod-derived types. Single source of truth for webhook body shapes.
// Re-exports preserved for backwards-compat callsites until the next sweep.
export type {
  GitHubInstallationPayload,
  GitHubInstallationRepositoriesPayload,
  GitHubPullRequestPayload,
} from "../schemas/webhooks/githubWebhook.schema.js";

export interface GitHubTreeFile {
  path: string;
  type: "blob" | "tree";
  sha: string;
  size?: number;
  url: string;
}

export interface GitHubCommit {
  sha: string;
  commit: {
    author: {
      name: string;
      date: string;
    };
    message: string;
  };
}

export interface GitHubInstallationToken {
  token: string;
  expires_at: string;
}

// P1.2d — commit list item from GET /repos/{owner}/{repo}/commits.
// Used by backfillRepoChangeEvents to walk recent commit history.
export interface GitHubCommitListItem {
  sha: string;
  commit: {
    author: {
      name?: string;
      email?: string;
      date?: string;        // ISO 8601 — author commit date
    };
    message: string;
  };
  author: {                 // distinct from commit.author — the linked GH user (may be null)
    login?: string;
  } | null;
  parents: Array<{ sha: string }>;
}

// P1.2d — file change record from GET /repos/{owner}/{repo}/commits/{sha}.
// We use only `filename` and `status` (paths only, NOT patch/diff content).
export interface GitHubCommitDetailFile {
  filename: string;
  status:
    | "added"
    | "removed"
    | "modified"
    | "renamed"
    | "copied"
    | "changed"
    | "unchanged"
    | "type_changed";
  previous_filename?: string;
}

export interface GitHubCommitDetail {
  sha: string;
  parents: Array<{ sha: string }>;
  files?: GitHubCommitDetailFile[];
  // Git author block — name is always present in the commit data itself,
  // regardless of whether GitHub can resolve the email to a user account.
  // Used by the backfill enrichment pass to heal legacy null-author rows.
  commit?: { author?: { name?: string | null } };
  // GitHub-resolved user object — null when the commit email isn't linked
  // to a GitHub account.
  author?: { login?: string | null } | null;
}

// ATL-016 — GitHubPushPayload + GitHubPushCommit moved to
// schemas/webhooks/githubWebhook.schema.ts as Zod-derived types.
export type {
  GitHubPushPayload,
  GitHubPushCommit,
} from "../schemas/webhooks/githubWebhook.schema.js";
