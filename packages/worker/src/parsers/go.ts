import type { ParsedImport } from "./treeSitter.js";

// Go import: import "pkg" or import ( "pkg1"\n "pkg2" )
const SINGLE_IMPORT = /\bimport\s+"([^"]+)"/g;
const BLOCK_IMPORT = /\bimport\s+\(([^)]+)\)/g;
const QUOTED_PATH = /"([^"]+)"/g;

export function parseGo(content: string): ParsedImport[] {
  const imports: ParsedImport[] = [];
  const seen = new Set<string>();

  // Single imports
  let match: RegExpExecArray | null;
  while ((match = SINGLE_IMPORT.exec(content)) !== null) {
    const importPath = match[1];
    if (importPath && !seen.has(importPath)) {
      seen.add(importPath);
      imports.push({ importPath, kind: "import" });
    }
  }

  // Block imports
  const blockRegex = new RegExp(BLOCK_IMPORT.source, BLOCK_IMPORT.flags);
  while ((match = blockRegex.exec(content)) !== null) {
    const block = match[1];
    const pathRegex = new RegExp(QUOTED_PATH.source, QUOTED_PATH.flags);
    let pathMatch: RegExpExecArray | null;
    while ((pathMatch = pathRegex.exec(block)) !== null) {
      const importPath = pathMatch[1];
      if (importPath && !seen.has(importPath)) {
        seen.add(importPath);
        imports.push({ importPath, kind: "import" });
      }
    }
  }

  return imports;
}
