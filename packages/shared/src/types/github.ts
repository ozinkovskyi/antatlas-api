export interface GitHubInstallationPayload {
  action: "created" | "deleted" | "suspend" | "unsuspend" | "new_permissions_accepted";
  installation: {
    id: number;
    account: {
      login: string;
      type: "User" | "Organization";
    };
    permissions: Record<string, string>;
  };
}

export interface GitHubInstallationRepositoriesPayload {
  action: "added" | "removed";
  installation: {
    id: number;
  };
  repositories_added: Array<{ id: number; name: string; full_name: string; private: boolean }>;
  repositories_removed: Array<{ id: number; name: string; full_name: string }>;
}

export interface GitHubPullRequestPayload {
  action: "opened" | "closed" | "reopened" | "synchronize" | "merged";
  number: number;
  pull_request: {
    title: string;
    user: { login: string };
    merged: boolean;
    merged_at: string | null;
    base: { repo: { id: number; full_name: string } };
  };
  repository: {
    id: number;
    name: string;
    full_name: string;
  };
}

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

// P1.2b — GitHub push webhook payload (subset we consume).
// We type `message` only because P2.8 needs the HEADLINE for parseCommitKind
// at the route boundary; the route reads it, parses the kind, and discards
// the rest before constructing the BullMQ payload.
export interface GitHubPushCommit {
  id: string;                     // commit SHA
  timestamp: string;              // ISO 8601
  message?: string;               // P2.8 — headline read for kind parse, then dropped
  author: {
    name?: string;
    email?: string;
    username?: string;            // GitHub login (absent if author isn't linked)
  };
  added?: string[];
  removed?: string[];
  modified?: string[];
}

export interface GitHubPushPayload {
  ref: string;                    // "refs/heads/main"
  before: string;                 // "0000…0000" on branch creation
  after: string;                  // head commit sha
  created?: boolean;
  deleted?: boolean;
  forced?: boolean;
  commits: GitHubPushCommit[];
  head_commit: GitHubPushCommit | null;
  repository: {
    id: number;
    name: string;
    full_name: string;
  };
}
