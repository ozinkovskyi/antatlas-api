import { PrismaClient } from "@prisma/client";
import { decrypt, encrypt } from "../utils/crypto.js";
import type { ConfluenceSpace, ConfluencePage, AtlassianTokenResponse } from "../types/confluence.js";

// Confluence integration client — moved to @antatlas/shared in C1 so both
// worker and API can fetch page content via a single audited path. Config
// (CONFLUENCE_CLIENT_ID/SECRET + ENCRYPTION_KEY) is read from process.env
// at call time; both worker and API validate these via Zod at startup,
// so they're guaranteed present whenever a route or job actually runs.

const prisma = new PrismaClient();
const ATLASSIAN_TOKEN_URL = "https://auth.atlassian.com/oauth/token";

function requiredEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(
      `Missing required env var "${name}" — Confluence integration cannot run. ` +
        `Both worker and API must validate this var at startup via their config.ts.`,
    );
  }
  return v;
}

export async function getValidToken(
  orgId: string,
): Promise<{ token: string; cloudId: string; siteUrl: string }> {
  const encryptionKey = requiredEnv("ENCRYPTION_KEY");
  const conn = await prisma.confluenceConnection.findUniqueOrThrow({
    where: { orgId },
  });

  // If token expires in > 5 minutes, use it as-is
  if (conn.tokenExpiresAt > new Date(Date.now() + 5 * 60 * 1000)) {
    return {
      token: decrypt(conn.accessToken, encryptionKey),
      cloudId: conn.cloudId,
      siteUrl: conn.siteUrl,
    };
  }

  // Refresh the token
  const clientId = requiredEnv("CONFLUENCE_CLIENT_ID");
  const clientSecret = requiredEnv("CONFLUENCE_CLIENT_SECRET");

  const resp = await fetch(ATLASSIAN_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: decrypt(conn.refreshToken, encryptionKey),
    }),
  });

  if (!resp.ok) {
    throw new Error(`Failed to refresh Confluence token: ${resp.status} ${await resp.text()}`);
  }

  const tokens = (await resp.json()) as AtlassianTokenResponse;

  await prisma.confluenceConnection.update({
    where: { orgId },
    data: {
      accessToken: encrypt(tokens.access_token, encryptionKey),
      refreshToken: encrypt(tokens.refresh_token, encryptionKey),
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

// F1 — `versionMessage` is the optional human-readable revision label
// Atlassian shows in the page history sidebar. The writeback uses
// "Suggested by AntAtlas (proposal <id>)" so reviewers can attribute
// the new revision to us without inspecting body content.
// `throwOnError=false` lets the caller branch on HTTP status (404 vs 409
// vs 401 etc) — the default `true` keeps the legacy create-doc flow
// behavior so unrelated callers don't change.
//
// 2026-05-21 — flipped `status: "draft"` → `"current"` so this PUT
// actually publishes the new revision instead of staging an unpublished
// draft that Confluence sits on. The previous draft semantics made
// every Approve flow look successful at our worker layer (Confluence
// returned 200) while the published `version.when` never advanced —
// the next Confluence ingest then pulled the still-stale value and the
// dashboard regressed to Critical right after the user clicked Approve.
// See docs/backlog/deploy-skew-handling.md for the diagnostic write-up
// of how that gap was identified.
export interface UpdatePageOptions {
  versionMessage?: string;
  throwOnError?: boolean;
}

export interface UpdatePageResult {
  ok: boolean;
  status: number;
  body: { id: string; title: string; _links: { webui: string } } | null;
  errorBody: string | null;
}

export async function updatePage(
  cloudId: string,
  pageId: string,
  title: string,
  bodyHtml: string,
  versionNumber: number,
  token: string,
  options: UpdatePageOptions = {},
): Promise<UpdatePageResult> {
  const url = `${baseUrl(cloudId)}/wiki/api/v2/pages/${pageId}`;
  const versionMessage = options.versionMessage;
  const throwOnError = options.throwOnError ?? true;

  const resp = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      id: pageId,
      // PUBLISH directly. With "draft" here, Confluence creates an
      // unpublished revision and the live page's `version.when` does
      // not advance — see comment block above for the bug history.
      status: "current",
      title,
      version: {
        number: versionNumber + 1,
        ...(versionMessage ? { message: versionMessage } : {}),
      },
      body: {
        representation: "storage",
        value: bodyHtml,
      },
    }),
  });

  if (!resp.ok) {
    const errBody = await resp.text();
    if (throwOnError) {
      throw new Error(`Failed to update Confluence page ${pageId}: ${resp.status} ${errBody}`);
    }
    return { ok: false, status: resp.status, body: null, errorBody: errBody };
  }

  const body = (await resp.json()) as { id: string; title: string; _links: { webui: string } };
  return { ok: true, status: resp.status, body, errorBody: null };
}

// F1 — read the current version number so we can PUT version+1. Returns
// the version number on success, or { ok: false, status } so callers can
// distinguish 404 (page deleted) from 401 (auth lost).
//
// A1 — also surfaces the Confluence page state (`pageStatus`) so the worker
// can detect target-state-blocked situations (target already in `draft` /
// `archived` / `trashed`) before attempting the version+1 PUT. The
// state is on the wire on every v2 page fetch; we just parse more of it.
// Distinct field name (`pageStatus`, not `status`) avoids confusion with
// the HTTP status used on the failure variant.
export async function getCurrentPageVersion(
  cloudId: string,
  pageId: string,
  token: string,
): Promise<
  | { ok: true; version: number; title: string; pageStatus: "current" | "archived" | "trashed" }
  | { ok: false; status: number }
> {
  const url = `${baseUrl(cloudId)}/wiki/api/v2/pages/${pageId}?body-format=storage`;
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!resp.ok) {
    return { ok: false, status: resp.status };
  }
  const data = (await resp.json()) as {
    title: string;
    version: { number: number };
    status?: string;
  };
  // The page's lifecycle state (`current` / `archived` / `trashed`). Note:
  // v2's error message "DRAFT pages do not support multiple versions" is
  // misleading — that's about an existing DRAFT REVISION sitting on top
  // of the published page, not the page's lifecycle. We probe for an
  // existing draft revision via `getExistingDraftRevision` below.
  // Default to "current" for unknown values so the existing 4xx
  // classifier remains the backstop.
  const raw = data.status;
  const pageStatus: "current" | "draft" | "archived" | "trashed" =
    raw === "archived" || raw === "trashed" ? raw : "current";
  return { ok: true, version: data.version.number, title: data.title, pageStatus };
}

// B1 — proactive `targetMeta` for the proposal detail UI. Composes the
// existing version + draft-revision probes so callers (API detail
// route) hit Confluence once per detail-panel open. Returns enough
// state for the frontend chip to pre-gate the Approve button before
// any wasted click.
//
// `lastEditedAt` is null in v1 — the v2 page-fetch DOES return
// `version.createdAt` (effectively the last-edited time) but threading
// it through is a follow-up. The chip's primary signal is
// `pageStatus` + `hasExistingDraft`, both of which are wired here.
export async function getPageMetadata(
  cloudId: string,
  pageId: string,
  token: string,
): Promise<
  | {
      ok: true;
      pageStatus: "current" | "archived" | "trashed";
      version: number;
      lastEditedAt: string | null;
      hasExistingDraft: boolean;
    }
  | { ok: false; status: number }
> {
  const [versionResult, draftProbe] = await Promise.all([
    getCurrentPageVersion(cloudId, pageId, token),
    getExistingDraftRevision(cloudId, pageId, token),
  ]);
  if (!versionResult.ok) {
    return { ok: false, status: versionResult.status };
  }
  return {
    ok: true,
    pageStatus: versionResult.pageStatus,
    version: versionResult.version,
    lastEditedAt: null,
    hasExistingDraft: draftProbe.exists,
  };
}

// A2.b — probe for an existing draft revision on a published page. v2's
// PUT /pages/{id} with `status: draft` creates a DRAFT revision in a
// version stream parallel to the published version. If a draft already
// exists, our write would either fail with 400 ("multiple versions") or
// would version-conflict; either way, overwriting WIP is the wrong
// product behaviour. Reviewers must resolve in Confluence first.
//
// Implementation: `GET /pages/{id}?status=draft` returns 200 with the
// draft if one exists, 404 otherwise. No body parsing needed for the
// existence probe; we just need the status code.
export async function getExistingDraftRevision(
  cloudId: string,
  pageId: string,
  token: string,
): Promise<{ exists: boolean }> {
  const url = `${baseUrl(cloudId)}/wiki/api/v2/pages/${pageId}?status=draft`;
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  // 200 → a draft exists. 404 → no draft. Any other code → conservative:
  // assume no draft so the caller falls through to the existing 4xx
  // classifier (don't add a new false-positive block surface).
  return { exists: resp.status === 200 };
}

function extractCursor(nextUrl: string): string | null {
  try {
    const url = new URL("https://placeholder.com" + nextUrl);
    return url.searchParams.get("cursor");
  } catch {
    return null;
  }
}
