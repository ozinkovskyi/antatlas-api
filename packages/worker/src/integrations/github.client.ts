import { createSign } from "node:crypto";
import { config } from "../config.js";
import type {
  GitHubInstallationToken,
  GitHubTreeFile,
  GitHubCommit,
} from "@antatlas/shared";

const GITHUB_API = "https://api.github.com";

interface GithubRepo {
  id: number;
  name: string;
  full_name: string;
  default_branch: string;
  language: string | null;
}

// Generate a GitHub App JWT (valid for 10 minutes)
function generateAppJwt(): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iat: now - 60, exp: now + 600, iss: config.GITHUB_APP_ID }),
  ).toString("base64url");

  const signingInput = `${header}.${payload}`;
  const privateKey = config.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n");

  const sign = createSign("RSA-SHA256");
  sign.update(signingInput);
  const signature = sign.sign(privateKey, "base64url");

  return `${signingInput}.${signature}`;
}

export async function getInstallationToken(installationId: number): Promise<string> {
  const jwt = generateAppJwt();
  const resp = await fetch(
    `${GITHUB_API}/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );

  if (!resp.ok) {
    throw new Error(`Failed to get installation token: ${resp.status} ${await resp.text()}`);
  }

  const data = (await resp.json()) as GitHubInstallationToken;
  return data.token;
}

export async function listRepos(token: string): Promise<GithubRepo[]> {
  const repos: GithubRepo[] = [];
  let page = 1;

  while (true) {
    const resp = await fetch(
      `${GITHUB_API}/installation/repositories?per_page=100&page=${page}`,
      {
        headers: {
          Authorization: `token ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );

    if (!resp.ok) {
      throw new Error(`Failed to list repos: ${resp.status}`);
    }

    const data = (await resp.json()) as { repositories: GithubRepo[]; total_count: number };
    repos.push(...data.repositories);

    if (repos.length >= data.total_count) break;
    page++;
  }

  return repos;
}

export async function getFileTree(
  token: string,
  owner: string,
  repo: string,
  branch: string,
): Promise<GitHubTreeFile[]> {
  const resp = await fetch(
    `${GITHUB_API}/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`,
    {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );

  if (!resp.ok) {
    throw new Error(`Failed to get file tree for ${owner}/${repo}: ${resp.status}`);
  }

  const data = (await resp.json()) as { tree: GitHubTreeFile[]; truncated: boolean };
  // GitHub caps recursive tree responses at ~100K entries / ~7MB. When the
  // repo exceeds that, `truncated=true` and we get a partial tree. Silently
  // ingesting a half-tree corrupts the freshness picture for giant repos
  // (Linux-kernel scale) — surface as an error instead so the caller's
  // try/catch records the skip explicitly. Per-directory pagination is the
  // proper fix for genuine giant-repo support; not implemented yet.
  if (data.truncated) {
    throw new Error(
      `getFileTree truncated for ${owner}/${repo}: GitHub returned ${data.tree.length} entries with truncated=true. ` +
        `Repo exceeds GitHub's ~100K-file recursive-tree cap. Per-directory pagination not yet implemented.`,
    );
  }
  return data.tree.filter((item) => item.type === "blob");
}

export async function getFileContent(
  token: string,
  owner: string,
  repo: string,
  path: string,
  ref?: string,
): Promise<string> {
  const url = new URL(
    `${GITHUB_API}/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}`,
  );
  if (ref) url.searchParams.set("ref", ref);

  const resp = await fetch(url.toString(), {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

  if (!resp.ok) {
    throw new Error(`Failed to get file content ${path}${ref ? `@${ref}` : ""}: ${resp.status}`);
  }

  const data = (await resp.json()) as { content: string; encoding: string };
  if (data.encoding !== "base64") {
    throw new Error(`Unexpected encoding: ${data.encoding}`);
  }

  return Buffer.from(data.content.replace(/\n/g, ""), "base64").toString("utf8");
}

// Variant that distinguishes "file genuinely doesn't exist" (404 → null) from
// "request failed for some other reason" (throw). Lets callers handle optional
// files (CODEOWNERS, config files) without conflating absence with errors that
// should preserve last-known-good state.
export async function getFileContentOrNull(
  token: string,
  owner: string,
  repo: string,
  path: string,
  ref?: string,
): Promise<string | null> {
  const url = new URL(
    `${GITHUB_API}/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}`,
  );
  if (ref) url.searchParams.set("ref", ref);

  const resp = await fetch(url.toString(), {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

  if (resp.status === 404) return null;
  if (!resp.ok) {
    throw new Error(`Failed to get file content ${path}${ref ? `@${ref}` : ""}: ${resp.status}`);
  }

  const data = (await resp.json()) as { content: string; encoding: string };
  if (data.encoding !== "base64") {
    throw new Error(`Unexpected encoding: ${data.encoding}`);
  }

  return Buffer.from(data.content.replace(/\n/g, ""), "base64").toString("utf8");
}

// P1.2d — list recent commits (default branch). Used by backfill to populate
// RepoChangeEvent rows for repos that haven't received push webhooks yet
// (newly connected, long-inactive, or events were missed).
//
// The GitHub commits endpoint returns lightweight commit metadata; for the
// changed-file list per commit we follow up with getCommitDetail. We deliberately
// don't ask for the full patch — paths only, in line with the trust model.
export async function listCommits(
  token: string,
  owner: string,
  repo: string,
  opts: { since?: string; perPage?: number; sha?: string } = {},
): Promise<import("@antatlas/shared").GitHubCommitListItem[]> {
  const url = new URL(`${GITHUB_API}/repos/${owner}/${repo}/commits`);
  url.searchParams.set("per_page", String(opts.perPage ?? 50));
  if (opts.since) url.searchParams.set("since", opts.since);
  if (opts.sha) url.searchParams.set("sha", opts.sha);

  const resp = await fetch(url.toString(), {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

  if (!resp.ok) {
    throw new Error(`Failed to list commits for ${owner}/${repo}: ${resp.status}`);
  }

  return resp.json() as Promise<import("@antatlas/shared").GitHubCommitListItem[]>;
}

// P1.2d — get one commit's metadata + changed-file list. Used by backfill to
// populate ChangedFileSignal rows. We extract `files[].filename` and `.status`
// (paths only) and discard the rest. The patch field returned by GitHub is
// NOT consumed — see trust-model invariants.
export async function getCommitDetail(
  token: string,
  owner: string,
  repo: string,
  sha: string,
): Promise<import("@antatlas/shared").GitHubCommitDetail> {
  const resp = await fetch(
    `${GITHUB_API}/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}`,
    {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );

  if (!resp.ok) {
    throw new Error(`Failed to get commit ${sha} in ${owner}/${repo}: ${resp.status}`);
  }

  const data = (await resp.json()) as {
    sha: string;
    parents?: Array<{ sha: string }>;
    files?: Array<{ filename: string; status: string; previous_filename?: string }>;
    commit?: { author?: { name?: string | null } };
    author?: { login?: string | null } | null;
  };
  return {
    sha: data.sha,
    parents: data.parents ?? [],
    files: data.files as import("@antatlas/shared").GitHubCommitDetailFile[] | undefined,
    commit: data.commit,
    author: data.author,
  };
}

export async function getFileCommits(
  token: string,
  owner: string,
  repo: string,
  path: string,
): Promise<GitHubCommit[]> {
  const resp = await fetch(
    `${GITHUB_API}/repos/${owner}/${repo}/commits?path=${encodeURIComponent(path)}&per_page=1`,
    {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );

  if (!resp.ok) {
    return [];
  }

  return resp.json() as Promise<GitHubCommit[]>;
}

export async function getPRFiles(
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<Array<{ filename: string; additions: number; deletions: number }>> {
  const resp = await fetch(
    `${GITHUB_API}/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100`,
    {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );

  if (!resp.ok) {
    throw new Error(`Failed to get PR files: ${resp.status}`);
  }

  return resp.json() as Promise<Array<{ filename: string; additions: number; deletions: number }>>;
}
