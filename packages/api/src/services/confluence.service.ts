import { randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import type { AtlassianTokenResponse, AtlassianResource } from "@antatlas/shared";

const ATLASSIAN_AUTH_URL = "https://auth.atlassian.com/authorize";
const ATLASSIAN_TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const ATLASSIAN_RESOURCES_URL = "https://api.atlassian.com/oauth/token/accessible-resources";

const SCOPES = [
  "read:space:confluence",
  "read:page:confluence",
  "read:blogpost:confluence",
  "read:attachment:confluence",
  "read:user:confluence",
  "read:group:confluence",
  "search:confluence",
  "write:page:confluence",
  "offline_access",
].join(" ");

export function generateStateToken(): string {
  return randomBytes(32).toString("hex");
}

export function generateAuthUrl(state: string): string {
  const params = new URLSearchParams({
    audience: "api.atlassian.com",
    client_id: config.CONFLUENCE_CLIENT_ID,
    scope: SCOPES,
    redirect_uri: config.CONFLUENCE_CALLBACK_URL,
    state,
    response_type: "code",
    prompt: "consent",
  });
  return `${ATLASSIAN_AUTH_URL}?${params.toString()}`;
}

export async function exchangeCodeForTokens(code: string): Promise<AtlassianTokenResponse> {
  const resp = await fetch(ATLASSIAN_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: config.CONFLUENCE_CLIENT_ID,
      client_secret: config.CONFLUENCE_CLIENT_SECRET,
      code,
      redirect_uri: config.CONFLUENCE_CALLBACK_URL,
    }),
  });

  if (!resp.ok) {
    const error = await resp.text();
    throw new Error(`Failed to exchange Confluence code: ${resp.status} ${error}`);
  }

  return resp.json() as Promise<AtlassianTokenResponse>;
}

// P2.2 — verify the HMAC SHA-256 signature on an inbound Confluence webhook.
// Atlassian's REST-API webhooks (POST /wiki/rest/api/webhooks) sign every
// delivery with the per-webhook shared secret using `X-Hub-Signature` header
// (format `sha256=<hex>`, mirrors GitHub's). We use a single shared secret
// across all org subscriptions for now; per-org rotation is a Phase 3 ask.
//
// Returns true only when the signature decodes cleanly AND matches in
// constant time. Any deviation — wrong format, wrong length, wrong key —
// returns false silently (no information leak about which check failed).
export function verifyConfluenceWebhookSignature(
  rawBody: string,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature || !signature.startsWith("sha256=")) return false;
  const expected =
    "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
  const got = Buffer.from(signature);
  const want = Buffer.from(expected);
  if (got.length !== want.length) return false;
  try {
    return timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

export async function getCloudId(accessToken: string): Promise<AtlassianResource> {
  const resp = await fetch(ATLASSIAN_RESOURCES_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!resp.ok) {
    throw new Error(`Failed to get Atlassian cloud ID: ${resp.status}`);
  }

  const resources = (await resp.json()) as AtlassianResource[];
  const resource = resources[0];
  if (!resource) {
    throw new Error("No Atlassian cloud resources found for this account");
  }
  return resource;
}
