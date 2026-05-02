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

// P1.2b — GitHub push webhook payload (subset we consume).
// We deliberately do NOT type or use commit.message body; only sha + author
// metadata + the three path lists feed our event log.
export interface GitHubPushCommit {
  id: string;                     // commit SHA
  timestamp: string;              // ISO 8601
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
