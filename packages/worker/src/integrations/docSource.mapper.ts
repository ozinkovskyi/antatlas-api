import type { ConfluencePage, ConfluenceSpace } from "@antatlas/shared";

export interface DocSourceInput {
  orgId: string;
  provider: "confluence";
  externalId: string;
  title: string;
  url: string | null;
  spaceId: string | null;
  spaceName: string | null;
  contentHash: string | null;
  lastModifiedAt: Date | null;
  lastSyncedAt: Date;
}

export function mapConfluencePageToDocSource(args: {
  orgId: string;
  siteUrl: string;
  space: Pick<ConfluenceSpace, "id" | "key" | "name">;
  page: Pick<ConfluencePage, "id" | "title" | "version" | "_links">;
  contentHash: string | null;
  now?: Date;
}): DocSourceInput {
  const { orgId, siteUrl, space, page, contentHash } = args;
  const now = args.now ?? new Date();

  const lastModifiedAt = page.version?.createdAt ? new Date(page.version.createdAt) : null;
  const url = buildConfluenceUrl(siteUrl, page._links?.webui);

  return {
    orgId,
    provider: "confluence",
    externalId: page.id,
    title: page.title,
    url,
    spaceId: space.id,
    spaceName: space.name,
    contentHash,
    lastModifiedAt,
    lastSyncedAt: now,
  };
}

function buildConfluenceUrl(siteUrl: string, webuiPath: string | undefined): string | null {
  if (!siteUrl) return null;
  const trimmedSite = siteUrl.replace(/\/+$/, "");
  if (!webuiPath) return trimmedSite;
  const path = webuiPath.startsWith("/") ? webuiPath : `/${webuiPath}`;
  return `${trimmedSite}/wiki${path}`;
}
