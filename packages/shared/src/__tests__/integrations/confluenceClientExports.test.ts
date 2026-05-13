import { describe, it, expect } from "vitest";
import * as shared from "../../index.js";

// C1 — export-surface sanity. Belt-and-suspenders so accidental removal
// of a function from @antatlas/shared trips CI before downstream callers
// (api routes + worker shims) start erroring on import. Listed under
// confluenceClientExports rather than the broad index because that's
// the surface customers of the move (B1 runner, F1 runner, C1 route)
// actually depend on.

const REQUIRED_NAMES = [
  // Confluence client
  "getValidToken",
  "getPageContent",
  "getCurrentPageVersion",
  "updatePage",
  "createPage",
  "searchPageByTitle",
  "listSpaces",
  "listPages",
  // Audited fetch wrapper
  "withEphemeralFetch",
] as const;

describe("@antatlas/shared integrations export surface (C1)", () => {
  for (const name of REQUIRED_NAMES) {
    it(`exports ${name}`, () => {
      const value = (shared as Record<string, unknown>)[name];
      expect(value, `expected @antatlas/shared to export "${name}"`).toBeDefined();
      expect(typeof value).toBe("function");
    });
  }

  it("does NOT accidentally export an internal helper named baseUrl (private to the client)", () => {
    expect((shared as Record<string, unknown>).baseUrl).toBeUndefined();
  });
});
