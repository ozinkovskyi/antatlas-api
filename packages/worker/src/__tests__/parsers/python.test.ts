import { describe, it, expect } from "vitest";
import { parsePython } from "../../parsers/python.js";

describe("parsePython", () => {
  it("parses bare import statements", () => {
    const code = `import os`;
    const results = parsePython(code);
    expect(results.map((r) => r.importPath)).toContain("os");
  });

  it("parses 'from X import Y' statements", () => {
    const code = `from pathlib import Path`;
    const results = parsePython(code);
    expect(results.map((r) => r.importPath)).toContain("pathlib");
  });

  it("parses dotted module names", () => {
    const code = `import os.path\nfrom collections.abc import Callable`;
    const results = parsePython(code);
    const paths = results.map((r) => r.importPath);
    expect(paths).toContain("os.path");
    expect(paths).toContain("collections.abc");
  });

  it("deduplicates the same import", () => {
    const code = `import os\nimport os`;
    const results = parsePython(code);
    expect(results.filter((r) => r.importPath === "os")).toHaveLength(1);
  });

  it("handles multiple imports", () => {
    const code = `
import sys
import json
from typing import List, Dict
from pathlib import Path
    `;
    const results = parsePython(code);
    const paths = results.map((r) => r.importPath);
    expect(paths).toContain("sys");
    expect(paths).toContain("json");
    expect(paths).toContain("typing");
    expect(paths).toContain("pathlib");
  });

  it("returns empty array for file with no imports", () => {
    const code = `x = 42\nprint(x)`;
    expect(parsePython(code)).toHaveLength(0);
  });

  it("returns empty array for empty string", () => {
    expect(parsePython("")).toHaveLength(0);
  });
});
