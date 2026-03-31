import { describe, it, expect } from "vitest";
import { parseTypescript } from "../../parsers/typescript.js";

describe("parseTypescript", () => {
  it("parses ES6 named imports", () => {
    const code = `import { foo, bar } from './utils'`;
    const results = parseTypescript(code);
    expect(results.map((r) => r.importPath)).toContain("./utils");
  });

  it("parses default imports", () => {
    const code = `import React from 'react'`;
    const results = parseTypescript(code);
    expect(results.map((r) => r.importPath)).toContain("react");
  });

  it("parses namespace imports", () => {
    const code = `import * as path from 'node:path'`;
    const results = parseTypescript(code);
    expect(results.map((r) => r.importPath)).toContain("node:path");
  });

  it("parses dynamic imports", () => {
    const code = `const mod = await import('./dynamic')`;
    const results = parseTypescript(code);
    expect(results.map((r) => r.importPath)).toContain("./dynamic");
  });

  it("parses require calls", () => {
    const code = `const fs = require('fs')`;
    const results = parseTypescript(code);
    expect(results.map((r) => r.importPath)).toContain("fs");
  });

  it("deduplicates the same import path", () => {
    const code = `
      import { a } from './shared'
      import { b } from './shared'
    `;
    const results = parseTypescript(code);
    const paths = results.map((r) => r.importPath);
    expect(paths.filter((p) => p === "./shared")).toHaveLength(1);
  });

  it("handles multiple imports in one file", () => {
    const code = `
      import { useState } from 'react'
      import axios from 'axios'
      import type { Config } from './types'
    `;
    const results = parseTypescript(code);
    const paths = results.map((r) => r.importPath);
    expect(paths).toContain("react");
    expect(paths).toContain("axios");
    expect(paths).toContain("./types");
  });

  it("returns empty array for file with no imports", () => {
    const code = `const x = 42; console.log(x);`;
    expect(parseTypescript(code)).toHaveLength(0);
  });

  it("returns empty array for empty string", () => {
    expect(parseTypescript("")).toHaveLength(0);
  });
});
