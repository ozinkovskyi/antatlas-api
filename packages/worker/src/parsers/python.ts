import type { ParsedImport } from "./treeSitter.js";

const IMPORT_PATTERNS = [
  // import foo
  /^\s*import\s+([\w.]+)/gm,
  // from foo import bar
  /^\s*from\s+([\w.]+)\s+import/gm,
];

export function parsePython(content: string): ParsedImport[] {
  const imports: ParsedImport[] = [];
  const seen = new Set<string>();

  for (const pattern of IMPORT_PATTERNS) {
    let match: RegExpExecArray | null;
    const regex = new RegExp(pattern.source, pattern.flags);
    while ((match = regex.exec(content)) !== null) {
      const importPath = match[1];
      if (importPath && !seen.has(importPath)) {
        seen.add(importPath);
        imports.push({ importPath, kind: "from" });
      }
    }
  }

  return imports;
}
