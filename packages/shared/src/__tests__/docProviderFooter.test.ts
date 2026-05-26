import { describe, it, expect } from "vitest";
import {
  renderAttributionFooter,
  findExistingFooter,
  applyAttributionFooter,
} from "../docProviders/footer.js";

const footer = {
  approverDisplayName: "Bob Johnson",
  approverClerkUserId: "user_bob",
  approvedAt: new Date("2026-05-26T10:30:00Z"),
  antatlasProposalUrl: "https://antatlas.app/proposals/prop-1",
};

describe("renderAttributionFooter — provider-specific syntax", () => {
  it("Confluence: emits storage-format XHTML with data-antatlas sentinel", () => {
    const out = renderAttributionFooter("confluence", footer);
    expect(out).toContain('<hr/>');
    expect(out).toContain('data-antatlas="antatlas-attribution-footer"');
    expect(out).toContain("Approved by Bob Johnson on 2026-05-26");
    expect(out).toContain(
      '<a href="https://antatlas.app/proposals/prop-1">View in AntAtlas</a>',
    );
  });

  it("Confluence: XML-escapes user-controlled fields (XSS guard)", () => {
    const malicious = {
      ...footer,
      approverDisplayName: '<script>alert("xss")</script>',
      antatlasProposalUrl: 'https://x.com/"><script>1</script>',
    };
    const out = renderAttributionFooter("confluence", malicious);
    expect(out).not.toContain("<script>");
    expect(out).toContain("&lt;script&gt;");
    expect(out).toContain("&quot;&gt;&lt;script&gt;");
  });

  it("Notion/GitBook: Markdown with HTML-comment sentinel", () => {
    for (const provider of ["notion", "gitbook"] as const) {
      const out = renderAttributionFooter(provider, footer);
      expect(out).toContain("---");
      expect(out).toContain("<!-- antatlas-attribution-footer -->");
      expect(out).toContain("Approved by Bob Johnson on 2026-05-26");
      expect(out).toContain("[View in AntAtlas](https://antatlas.app/proposals/prop-1)");
    }
  });

  it("AntAtlas-native: structured marker (NOT inlined into body)", () => {
    const out = renderAttributionFooter("antatlas-native", footer);
    expect(out).toContain("__ANTATLAS_NATIVE_ATTRIBUTION__");
    expect(out).toContain("user_bob");
  });
});

describe("applyAttributionFooter — idempotent replace, not stack", () => {
  it("appends footer when body has none", () => {
    const body = "<p>Hello</p>";
    const out = applyAttributionFooter("confluence", body, footer);
    expect(out.startsWith("<p>Hello</p>")).toBe(true);
    expect(out).toContain("data-antatlas");
  });

  it("replaces an existing footer instead of stacking", () => {
    const body = "<p>Hello</p>";
    const once = applyAttributionFooter("confluence", body, footer);
    const twice = applyAttributionFooter("confluence", once, {
      ...footer,
      approverDisplayName: "Alice Smith",
      approvedAt: new Date("2026-05-27T10:30:00Z"),
    });

    // Exactly ONE footer in the final body.
    const hits = (twice.match(/data-antatlas/g) ?? []).length;
    expect(hits).toBe(1);
    // The latest approver replaces the earlier one.
    expect(twice).toContain("Approved by Alice Smith on 2026-05-27");
    expect(twice).not.toContain("Bob Johnson");
  });

  it("Notion: replace doesn't stack horizontal rules either", () => {
    const body = "Hello\n\nWorld";
    const once = applyAttributionFooter("notion", body, footer);
    const twice = applyAttributionFooter("notion", once, footer);
    // Two `---` would mean stacking; we expect exactly one footer
    const sentinelHits = (twice.match(/antatlas-attribution-footer/g) ?? []).length;
    expect(sentinelHits).toBe(1);
  });
});

describe("findExistingFooter — detection without mutation", () => {
  it("returns null when no footer present", () => {
    expect(findExistingFooter("confluence", "<p>Hello</p>")).toBeNull();
    expect(findExistingFooter("notion", "Hello")).toBeNull();
  });

  it("returns startIndex + length when footer present (Confluence)", () => {
    const body = "<p>Hello</p>" + renderAttributionFooter("confluence", footer);
    const found = findExistingFooter("confluence", body);
    expect(found).not.toBeNull();
    expect(found?.startIndex).toBe("<p>Hello</p>".length);
    expect(body.slice(found!.startIndex, found!.startIndex + found!.length)).toContain(
      "data-antatlas",
    );
  });
});
