import { describe, expect, it } from "vitest";
import { mapConfluencePageToDocSource } from "../../integrations/docSource.mapper.js";
import type { ConfluencePage, ConfluenceSpace } from "@antatlas/shared";

const space: Pick<ConfluenceSpace, "id" | "key" | "name"> = {
  id: "space-123",
  key: "ENG",
  name: "Engineering",
};

function makePage(over: Partial<ConfluencePage> = {}): Pick<ConfluencePage, "id" | "title" | "version" | "_links"> {
  return {
    id: "page-456",
    title: "Architecture Overview",
    version: { number: 4, createdAt: "2026-04-20T12:34:56.000Z" },
    _links: { webui: "/spaces/ENG/pages/456/Architecture+Overview" },
    ...over,
  };
}

describe("mapConfluencePageToDocSource", () => {
  it("maps required fields with provider=confluence", () => {
    const out = mapConfluencePageToDocSource({
      orgId: "org-1",
      siteUrl: "https://acme.atlassian.net",
      space,
      page: makePage(),
      contentHash: "abc123",
      now: new Date("2026-04-27T00:00:00.000Z"),
    });

    expect(out).toMatchObject({
      orgId: "org-1",
      provider: "confluence",
      externalId: "page-456",
      title: "Architecture Overview",
      spaceId: "space-123",
      spaceName: "Engineering",
      contentHash: "abc123",
    });
    expect(out.lastModifiedAt?.toISOString()).toBe("2026-04-20T12:34:56.000Z");
    expect(out.lastSyncedAt.toISOString()).toBe("2026-04-27T00:00:00.000Z");
  });

  it("builds an absolute URL from siteUrl + webui path", () => {
    const out = mapConfluencePageToDocSource({
      orgId: "org-1",
      siteUrl: "https://acme.atlassian.net",
      space,
      page: makePage(),
      contentHash: null,
    });
    expect(out.url).toBe("https://acme.atlassian.net/wiki/spaces/ENG/pages/456/Architecture+Overview");
  });

  it("strips trailing slashes from siteUrl and prefixes missing webui slash", () => {
    const out = mapConfluencePageToDocSource({
      orgId: "org-1",
      siteUrl: "https://acme.atlassian.net/",
      space,
      page: makePage({ _links: { webui: "spaces/ENG/pages/456" } }),
      contentHash: null,
    });
    expect(out.url).toBe("https://acme.atlassian.net/wiki/spaces/ENG/pages/456");
  });

  it("returns siteUrl-only URL when webui path is missing", () => {
    const out = mapConfluencePageToDocSource({
      orgId: "org-1",
      siteUrl: "https://acme.atlassian.net",
      space,
      page: makePage({ _links: { webui: undefined as unknown as string } }),
      contentHash: null,
    });
    expect(out.url).toBe("https://acme.atlassian.net");
  });

  it("returns null url when siteUrl is empty", () => {
    const out = mapConfluencePageToDocSource({
      orgId: "org-1",
      siteUrl: "",
      space,
      page: makePage(),
      contentHash: null,
    });
    expect(out.url).toBeNull();
  });

  it("returns null lastModifiedAt when version.createdAt is absent", () => {
    const out = mapConfluencePageToDocSource({
      orgId: "org-1",
      siteUrl: "https://acme.atlassian.net",
      space,
      page: makePage({ version: { number: 1, createdAt: undefined as unknown as string } }),
      contentHash: null,
    });
    expect(out.lastModifiedAt).toBeNull();
  });

  it("preserves null contentHash", () => {
    const out = mapConfluencePageToDocSource({
      orgId: "org-1",
      siteUrl: "https://acme.atlassian.net",
      space,
      page: makePage(),
      contentHash: null,
    });
    expect(out.contentHash).toBeNull();
  });
});
