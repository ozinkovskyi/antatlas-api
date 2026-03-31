import type { ParsedImport } from "./treeSitter.js";

// Regex-based fallback parser for TypeScript/JavaScript imports
// tree-sitter native modules can be tricky in ESM — this is robust and fast enough
const IMPORT_PATTERNS = [
  // ES6 import: import ... from '...'
  /\bimport\s+(?:[\w*{},\s]+\s+from\s+)?['"]([^'"]+)['"]/g,
  // Dynamic import: import('...')
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  // require: require('...')
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

export function parseTypescript(content: string): ParsedImport[] {
  const imports: ParsedImport[] = [];
  const seen = new Set<string>();

  for (const pattern of IMPORT_PATTERNS) {
    let match: RegExpExecArray | null;
    const regex = new RegExp(pattern.source, pattern.flags);
    while ((match = regex.exec(content)) !== null) {
      const importPath = match[1];
      if (importPath && !seen.has(importPath)) {
        seen.add(importPath);
        imports.push({ importPath, kind: "import" });
      }
    }
  }

  return imports;
}
