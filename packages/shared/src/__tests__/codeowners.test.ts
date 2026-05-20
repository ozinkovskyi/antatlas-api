import { describe, it, expect } from "vitest";
import { resolveOwners, type CodeownersRule } from "../utils/codeowners.js";

const rules = (entries: Array<[string, string[]]>): CodeownersRule[] =>
  entries.map(([pattern, owners]) => ({ pattern, owners }));

describe("resolveOwners — basic semantics", () => {
  it("returns [] when no rules match and no catch-all is set", () => {
    expect(
      resolveOwners(rules([["/docs/", ["@docs"]]]), "src/main.ts"),
    ).toEqual([]);
  });

  it("uses last-rule-wins (GitHub semantics, not first-match)", () => {
    const owners = resolveOwners(
      rules([
        ["*", ["@default"]],
        ["*.md", ["@docs"]],
      ]),
      "README.md",
    );
    expect(owners).toEqual(["@docs"]);
  });

  it("falls back to the catch-all rule when nothing else matches", () => {
    const owners = resolveOwners(
      rules([
        ["*", ["@default"]],
        ["/api/", ["@backend"]],
      ]),
      "scripts/build.sh",
    );
    expect(owners).toEqual(["@default"]);
  });
});

describe("resolveOwners — patterns", () => {
  const r = rules([
    ["*", ["@default"]],
    ["*.js", ["@js"]],
    ["*.md", ["@docs"]],
    ["/build/", ["@infra"]],
    ["docs/", ["@docs-any"]],
    ["/api/v1.yaml", ["@api"]],
    ["/scripts/deploy.sh", ["@release"]],
  ]);

  it("extension match (any depth)", () => {
    expect(resolveOwners(r, "src/util.js")).toEqual(["@js"]);
    expect(resolveOwners(r, "deep/nested/path/file.js")).toEqual(["@js"]);
  });

  it("extension match for *.md catches root README.md", () => {
    expect(resolveOwners(r, "README.md")).toEqual(["@docs"]);
  });

  it("anchored directory matches files inside it", () => {
    expect(resolveOwners(r, "build/out/main.js")).toEqual(["@infra"]);
  });

  it("anchored directory does NOT match same name deeper", () => {
    // `/build/` is anchored, so `src/build/file` should NOT match @infra.
    // It falls through to the catch-all.
    expect(resolveOwners(r, "src/build/file")).toEqual(["@default"]);
  });

  it("unanchored directory rule matches at any depth", () => {
    expect(resolveOwners(r, "packages/api/docs/intro.txt")).toEqual([
      "@docs-any",
    ]);
  });

  it("exact anchored file path", () => {
    expect(resolveOwners(r, "api/v1.yaml")).toEqual(["@api"]);
    expect(resolveOwners(r, "scripts/deploy.sh")).toEqual(["@release"]);
  });

  it("leading slash on input is stripped before matching", () => {
    expect(resolveOwners(r, "/api/v1.yaml")).toEqual(["@api"]);
  });
});

describe("resolveOwners — wildcards", () => {
  it("single `*` does not cross directory boundaries", () => {
    const r = rules([["src/*.ts", ["@src"]]]);
    expect(resolveOwners(r, "src/main.ts")).toEqual(["@src"]);
    expect(resolveOwners(r, "src/lib/main.ts")).toEqual([]);
  });

  it("double `**` matches across directories", () => {
    const r = rules([["**/test.ts", ["@tests"]]]);
    expect(resolveOwners(r, "test.ts")).toEqual(["@tests"]);
    expect(resolveOwners(r, "deeply/nested/test.ts")).toEqual(["@tests"]);
  });
});

describe("resolveOwners — multi-owner rules", () => {
  it("returns all owners of the matching rule", () => {
    const r = rules([["*", ["@a", "@b", "@my-org/team"]]]);
    expect(resolveOwners(r, "x")).toEqual(["@a", "@b", "@my-org/team"]);
  });
});

describe("resolveOwners — cc_api fixture (real-world)", () => {
  const r = rules([
    ["*", ["@ozinkovskyi"]],
    ["*.md", ["@ozinkovskyi"]],
    ["/routes/", ["@ozinkovskyi"]],
    ["/controllers/", ["@ozinkovskyi"]],
    ["/services/", ["@ozinkovskyi"]],
    ["/db/", ["@ozinkovskyi"]],
  ]);

  it("any file resolves to @ozinkovskyi (catch-all)", () => {
    expect(resolveOwners(r, "index.js")).toEqual(["@ozinkovskyi"]);
    expect(resolveOwners(r, "routes/users.js")).toEqual(["@ozinkovskyi"]);
    expect(resolveOwners(r, "controllers/auth.js")).toEqual(["@ozinkovskyi"]);
    expect(resolveOwners(r, "README.md")).toEqual(["@ozinkovskyi"]);
  });
});
