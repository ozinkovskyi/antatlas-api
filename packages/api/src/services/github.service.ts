import { createHmac, timingSafeEqual, createSign } from "node:crypto";
import { config } from "../config.js";

export function generateInstallUrl(state: string): string {
  return `https://github.com/apps/${config.GITHUB_APP_NAME}/installations/new?state=${encodeURIComponent(state)}`;
}

export function verifyWebhookSignature(payload: string, signature: string): boolean {
  if (!signature.startsWith("sha256=")) return false;
  const expected =
    "sha256=" + createHmac("sha256", config.GITHUB_WEBHOOK_SECRET).update(payload).digest("hex");
  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

function makeAppJwt(): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iat: now - 60, exp: now + 600, iss: config.GITHUB_APP_ID }),
  ).toString("base64url");
  const unsigned = `${header}.${payload}`;
  const sig = createSign("RSA-SHA256")
    .update(unsigned)
    .sign(config.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n"), "base64url");
  return `${unsigned}.${sig}`;
}

export async function getInstallation(installationId: number): Promise<{ accountLogin: string; accountType: string }> {
  const jwt = makeAppJwt();
  const res = await fetch(
    `https://api.github.com/app/installations/${installationId}`,
    {
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );
  if (!res.ok) throw new Error(`Failed to get installation: ${res.status}`);
  const data = await res.json() as { account: { login: string; type: string } };
  return { accountLogin: data.account.login, accountType: data.account.type };
}

export async function getInstallationToken(installationId: bigint): Promise<string> {
  const jwt = makeAppJwt();
  const res = await fetch(
    `https://api.github.com/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );
  if (!res.ok) throw new Error(`GitHub token exchange failed: ${res.status}`);
  const data = await res.json() as { token: string };
  return data.token;
}

export async function listInstallationRepos(token: string): Promise<Array<{ id: number; name: string; full_name: string; default_branch: string; language: string | null }>> {
  const all: Array<{ id: number; name: string; full_name: string; default_branch: string; language: string | null }> = [];
  let page = 1;
  while (true) {
    const res = await fetch(
      `https://api.github.com/installation/repositories?per_page=100&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );
    if (!res.ok) break;
    const data = await res.json() as { repositories: typeof all; total_count: number };
    all.push(...data.repositories);
    if (all.length >= data.total_count) break;
    page++;
  }
  return all;
}
