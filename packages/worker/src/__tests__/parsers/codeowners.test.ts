import { describe, it, expect } from "vitest";
import { parseCodeowners } from "../../parsers/codeowners.js";

describe("parseCodeowners", () => {
  it("parses a single catch-all rule", () => {
    const rules = parseCodeowners("* @octocat");
    expect(rules).toEqual([{ pattern: "*", owners: ["@octocat"] }]);
  });

  it("ignores blank lines and full-line comments", () => {
    const file = `
# top-level comment
* @octocat

  # indented comment
*.md @docs-team
    `;
    const rules = parseCodeowners(file);
    expect(rules).toEqual([
      { pattern: "*", owners: ["@octocat"] },
      { pattern: "*.md", owners: ["@docs-team"] },
    ]);
  });

  it("strips inline comments", () => {
    const rules = parseCodeowners("*.js @frontend # JS goes to frontend team");
    expect(rules).toEqual([{ pattern: "*.js", owners: ["@frontend"] }]);
  });

  it("supports multiple owners per rule", () => {
    const rules = parseCodeowners("/api/ @alice @bob @my-org/backend");
    expect(rules).toEqual([
      { pattern: "/api/", owners: ["@alice", "@bob", "@my-org/backend"] },
    ]);
  });

  it("accepts org/team handles", () => {
    const rules = parseCodeowners("/infra/ @acme/sre @acme/platform");
    expect(rules[0].owners).toEqual(["@acme/sre", "@acme/platform"]);
  });

  it("accepts email-style owners", () => {
    const rules = parseCodeowners("/billing/ docs@example.com @finance");
    expect(rules[0].owners).toEqual(["docs@example.com", "@finance"]);
  });

  it("drops invalid owner tokens but keeps valid ones", () => {
    const rules = parseCodeowners("/x/ not-a-handle @valid bare-email-without-at");
    expect(rules).toEqual([{ pattern: "/x/", owners: ["@valid"] }]);
  });

  it("drops a rule whose owners are all invalid", () => {
    const rules = parseCodeowners("/y/ bad another-bad");
    expect(rules).toEqual([]);
  });

  it("drops a pattern with no owners", () => {
    const rules = parseCodeowners("/z/");
    expect(rules).toEqual([]);
  });

  it("preserves order across multiple rules (caller relies on last-rule-wins)", () => {
    const file = `
* @owner-default
/docs/ @docs-team
/docs/special.md @special-owner
    `;
    const rules = parseCodeowners(file);
    expect(rules.map((r) => r.pattern)).toEqual([
      "*",
      "/docs/",
      "/docs/special.md",
    ]);
  });

  it("matches the cc_api fixture verbatim", () => {
    const file = `* @ozinkovskyi
*.md @ozinkovskyi
/routes/ @ozinkovskyi
/controllers/ @ozinkovskyi
/services/ @ozinkovskyi
/db/ @ozinkovskyi
`;
    const rules = parseCodeowners(file);
    expect(rules).toHaveLength(6);
    expect(rules.every((r) => r.owners[0] === "@ozinkovskyi")).toBe(true);
  });
});
