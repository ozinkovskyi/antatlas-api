import { describe, expect, it } from "vitest";
import { extractStructuralFingerprint } from "../utils/structuralFingerprint.js";

describe("extractStructuralFingerprint", () => {
  it("returns an empty fingerprint for null/empty input", () => {
    for (const v of [null, undefined, ""]) {
      const fp = extractStructuralFingerprint(v);
      expect(fp).toEqual({
        version: 1,
        headings: [],
        linkUrls: [],
        codeBlockHashes: [],
        contentLength: 0,
      });
    }
  });

  it("extracts h1-h6 headings in document order", () => {
    const html = `
      <h1>Top</h1>
      <p>intro</p>
      <h2>Section A</h2>
      <h3>Subsection A.1</h3>
      <h2>Section B</h2>
      <h6>tiny</h6>
    `;
    const fp = extractStructuralFingerprint(html);
    expect(fp.headings).toEqual(["Top", "Section A", "Subsection A.1", "Section B", "tiny"]);
  });

  it("strips inline tags inside heading text", () => {
    const html = `<h1>Hello <strong>world</strong> and <em>friends</em></h1>`;
    const fp = extractStructuralFingerprint(html);
    expect(fp.headings).toEqual(["Hello world and friends"]);
  });

  it("collects unique outbound link URLs (sorted)", () => {
    const html = `
      <a href="https://example.com/a">first</a>
      <a href="https://example.com/b">second</a>
      <a href="https://example.com/a">duplicate</a>
    `;
    const fp = extractStructuralFingerprint(html);
    expect(fp.linkUrls).toEqual(["https://example.com/a", "https://example.com/b"]);
  });

  it("captures Confluence ri:url link macros", () => {
    const html = `
      <ac:link><ri:url ri:value="https://docs.example.com/guide" /></ac:link>
      <a href="https://example.com/x">also</a>
    `;
    const fp = extractStructuralFingerprint(html);
    expect(fp.linkUrls).toEqual(["https://docs.example.com/guide", "https://example.com/x"]);
  });

  it("hashes Confluence code-macro CDATA blocks", () => {
    const html = `
      <ac:structured-macro ac:name="code">
        <ac:parameter ac:name="language">typescript</ac:parameter>
        <ac:plain-text-body><![CDATA[const x = 1;]]></ac:plain-text-body>
      </ac:structured-macro>
      <ac:structured-macro ac:name="code">
        <ac:plain-text-body><![CDATA[const y = 2;]]></ac:plain-text-body>
      </ac:structured-macro>
    `;
    const fp = extractStructuralFingerprint(html);
    expect(fp.codeBlockHashes).toHaveLength(2);
    expect(fp.codeBlockHashes.every((h) => /^[0-9a-f]{16}$/.test(h))).toBe(true);
  });

  it("extracts plain HTML <pre><code> blocks but does not double-count nested <code>", () => {
    const html = `
      <pre><code>plain pre code</code></pre>
      <p>see <code>inlineCode()</code> for usage</p>
    `;
    const fp = extractStructuralFingerprint(html);
    expect(fp.codeBlockHashes).toHaveLength(2);
  });

  it("is deterministic — same input → same fingerprint", () => {
    const html = `<h1>Title</h1><a href="https://example.com">link</a><pre>code</pre>`;
    const a = extractStructuralFingerprint(html);
    const b = extractStructuralFingerprint(html);
    expect(a).toEqual(b);
  });

  it("yields a different fingerprint when a heading is added", () => {
    const before = `<h1>A</h1><h2>B</h2>`;
    const after = `<h1>A</h1><h2>B</h2><h2>C</h2>`;
    const fpA = extractStructuralFingerprint(before);
    const fpB = extractStructuralFingerprint(after);
    expect(fpA.headings).not.toEqual(fpB.headings);
  });

  it("yields a different fingerprint when a code block is replaced", () => {
    const a = `<pre><code>const x = 1;</code></pre>`;
    const b = `<pre><code>const x = 2;</code></pre>`;
    expect(extractStructuralFingerprint(a).codeBlockHashes).not.toEqual(
      extractStructuralFingerprint(b).codeBlockHashes,
    );
  });

  it("does not throw on malformed HTML", () => {
    const html = `<h1>broken<a href=`;
    expect(() => extractStructuralFingerprint(html)).not.toThrow();
  });

  it("records utf-8 byte length, not character count", () => {
    const html = "<p>café 🦋</p>";
    const fp = extractStructuralFingerprint(html);
    expect(fp.contentLength).toBe(Buffer.byteLength(html, "utf8"));
  });
});
