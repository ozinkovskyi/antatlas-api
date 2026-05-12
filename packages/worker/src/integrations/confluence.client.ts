import { PrismaClient } from "@prisma/client";
import { decrypt, encrypt } from "@antatlas/shared";
import { config } from "../config.js";
import type { ConfluenceSpace, ConfluencePage, AtlassianTokenResponse } from "@antatlas/shared";

const prisma = new PrismaClient();
const ATLASSIAN_TOKEN_URL = "https://auth.atlassian.com/oauth/token";

export async function getValidToken(orgId: string): Promise<{ token: string; cloudId: string; siteUrl: string }> {
  const conn = await prisma.confluenceConnection.findUniqueOrThrow({
    where: { orgId },
  });

  // If token expires in > 5 minutes, use it as-is
  if (conn.tokenExpiresAt > new Date(Date.now() + 5 * 60 * 1000)) {
    return {
      token: decrypt(conn.accessToken, config.ENCRYPTION_KEY),
      cloudId: conn.cloudId,
      siteUrl: conn.siteUrl,
    };
  }

  // Refresh the token
  const resp = await fetch(ATLASSIAN_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: config.CONFLUENCE_CLIENT_ID,
      client_secret: config.CONFLUENCE_CLIENT_SECRET,
      refresh_token: decrypt(conn.refreshToken, config.ENCRYPTION_KEY),
    }),
  });

  if (!resp.ok) {
    throw new Error(`Failed to refresh Confluence token: ${resp.status} ${await resp.text()}`);
  }

  const tokens = (await resp.json()) as AtlassianTokenResponse;

  await prisma.confluenceConnection.update({
    where: { orgId },
    data: {
      accessToken: encrypt(tokens.access_token, config.ENCRYPTION_KEY),
      refreshToken: encrypt(tokens.refresh_token, config.ENCRYPTION_KEY),
      tokenExpiresAt: new Date(Date.now() + tokens.expires_in * 1000),
    },
  });

  return {
    token: tokens.access_token,
    cloudId: conn.cloudId,
    siteUrl: conn.siteUrl,
  };
}

function baseUrl(cloudId: string): string {
  return `https://api.atlassian.com/ex/confluence/${cloudId}`;
}

export async function listSpaces(cloudId: string, token: string): Promise<ConfluenceSpace[]> {
  const spaces: ConfluenceSpace[] = [];
  let cursor: string | null = null;

  do {
    const url = new URL(`${baseUrl(cloudId)}/wiki/api/v2/spaces`);
    url.searchParams.set("limit", "250");
    url.searchParams.set("status", "current");
    if (cursor) url.searchParams.set("cursor", cursor);

    const resp = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });

    if (!resp.ok) throw new Error(`Failed to list Confluence spaces: ${resp.status}`);

    const data = (await resp.json()) as {
      results: ConfluenceSpace[];
      _links: { next?: string };
    };
    spaces.push(...data.results);
    cursor = data._links.next ? extractCursor(data._links.next) : null;
  } while (cursor);

  return spaces;
}

export async function listPages(
  cloudId: string,
  spaceId: string,
  token: string,
): Promise<ConfluencePage[]> {
  const pages: ConfluencePage[] = [];
  let cursor: string | null = null;

  do {
    const url = new URL(`${baseUrl(cloudId)}/wiki/api/v2/spaces/${spaceId}/pages`);
    url.searchParams.set("limit", "250");
    // Atlassian's v2 bulk listing rejects `draft` as a status value with HTTP
    // 400 — `BulkFetchAllowedPageStatus` only accepts ARCHIVED / CURRENT /
    // DELETED / TRASHED. Drafts must be retrieved one-at-a-time via the
    // direct `/pages/{id}` endpoint. The reconcile pass therefore treats
    // local rows with `status='draft'` as owned-by-us and never deletes them
    // from the bulk-listing diff. See reconcileDeletions below.
    if (cursor) url.searchParams.set("cursor", cursor);

    const resp = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });

    if (!resp.ok) throw new Error(`Failed to list Confluence pages for space ${spaceId}: ${resp.status}`);

    const data = (await resp.json()) as {
      results: ConfluencePage[];
      _links: { next?: string };
    };
    pages.push(...data.results);
    cursor = data._links.next ? extractCursor(data._links.next) : null;
  } while (cursor);

  return pages;
}

// Returns Confluence "storage format" — HTML-like XML with custom Atlassian
// elements (<ac:structured-macro>, <ri:url>, etc.). We rely on this format
// throughout the matcher and fingerprint pipeline.
//
// P3.B.6 — extractStructuralFingerprint also handles ADF (atlas_doc_format)
// JSON via JSON shape detection, so future migration to body-format=
// atlas_doc_format does not require parser changes. To switch, change the
// query param below; the rest of the pipeline auto-adapts.
export async function getPageContent(
  cloudId: string,
  pageId: string,
  token: string,
): Promise<string> {
  const url = `${baseUrl(cloudId)}/wiki/api/v2/pages/${pageId}?body-format=storage`;
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });

  if (!resp.ok) throw new Error(`Failed to get page ${pageId}: ${resp.status}`);

  const data = (await resp.json()) as ConfluencePage;
  return data.body?.storage?.value ?? "";
}

export async function searchPageByTitle(
  cloudId: string,
  spaceId: string,
  title: string,
  token: string,
): Promise<ConfluencePage | null> {
  const url = new URL(`${baseUrl(cloudId)}/wiki/api/v2/spaces/${spaceId}/pages`);
  url.searchParams.set("title", title);
  url.searchParams.set("limit", "1");

  const resp = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });

  if (!resp.ok) throw new Error(`Failed to search pages by title in space ${spaceId}: ${resp.status}`);

  const data = (await resp.json()) as { results: ConfluencePage[] };
  return data.results[0] ?? null;
}

export async function createPage(
  cloudId: string,
  confluenceSpaceId: string,
  title: string,
  bodyHtml: string,
  token: string,
  opts?: { parentId?: string; status?: "draft" | "current" },
): Promise<{ id: string; title: string; _links: { webui: string } }> {
  const url = `${baseUrl(cloudId)}/wiki/api/v2/pages`;

  const body: Record<string, unknown> = {
    spaceId: confluenceSpaceId,
    status: opts?.status ?? "draft",
    title,
    body: {
      representation: "storage",
      value: bodyHtml,
    },
  };

  if (opts?.parentId) {
    body.parentId = opts.parentId;
  }

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const errBody = await resp.text();
    throw new Error(`Failed to create Confluence page: ${resp.status} ${errBody}`);
  }

  return resp.json() as Promise<{ id: string; title: string; _links: { webui: string } }>;
}

export async function updatePage(
  cloudId: string,
  pageId: string,
  title: string,
  bodyHtml: string,
  versionNumber: number,
  token: string,
): Promise<{ id: string; title: string; _links: { webui: string } }> {
  const url = `${baseUrl(cloudId)}/wiki/api/v2/pages/${pageId}`;

  const resp = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      id: pageId,
      status: "draft",
      title,
      version: { number: versionNumber + 1 },
      body: {
        representation: "storage",
        value: bodyHtml,
      },
    }),
  });

  if (!resp.ok) {
    const errBody = await resp.text();
    throw new Error(`Failed to update Confluence page ${pageId}: ${resp.status} ${errBody}`);
  }

  return resp.json() as Promise<{ id: string; title: string; _links: { webui: string } }>;
}

function extractCursor(nextUrl: string): string | null {
  try {
    const url = new URL("https://placeholder.com" + nextUrl);
    return url.searchParams.get("cursor");
  } catch {
    return null;
  }
}
