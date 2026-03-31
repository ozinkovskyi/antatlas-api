import { describe, it, expect } from "vitest";
import { parseGo } from "../../parsers/go.js";

describe("parseGo", () => {
  it("parses single-line import", () => {
    const code = `import "fmt"`;
    const results = parseGo(code);
    expect(results.map((r) => r.importPath)).toContain("fmt");
  });

  it("parses block imports", () => {
    const code = `
import (
  "fmt"
  "os"
  "net/http"
)
    `;
    const results = parseGo(code);
    const paths = results.map((r) => r.importPath);
    expect(paths).toContain("fmt");
    expect(paths).toContain("os");
    expect(paths).toContain("net/http");
  });

  it("parses aliased block imports", () => {
    const code = `
import (
  log "github.com/sirupsen/logrus"
  "encoding/json"
)
    `;
    const results = parseGo(code);
    const paths = results.map((r) => r.importPath);
    expect(paths).toContain("github.com/sirupsen/logrus");
    expect(paths).toContain("encoding/json");
  });

  it("deduplicates the same import", () => {
    const code = `import "fmt"\nimport "fmt"`;
    const results = parseGo(code);
    expect(results.filter((r) => r.importPath === "fmt")).toHaveLength(1);
  });

  it("returns empty array for file with no imports", () => {
    const code = `package main\nfunc main() {}`;
    expect(parseGo(code)).toHaveLength(0);
  });

  it("returns empty array for empty string", () => {
    expect(parseGo("")).toHaveLength(0);
  });
});
