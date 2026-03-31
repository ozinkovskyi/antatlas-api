// tree-sitter setup + language loading
// Uses dynamic imports to handle native modules in ESM context

export interface ParsedImport {
  importPath: string;
  kind: "import" | "require" | "from";
}

export type LanguageParser = (content: string) => ParsedImport[];

// Lazy-loaded parsers per language
let _typescriptParser: LanguageParser | null = null;
let _pythonParser: LanguageParser | null = null;
let _goParser: LanguageParser | null = null;

export async function getTypescriptParser(): Promise<LanguageParser> {
  if (!_typescriptParser) {
    const { parseTypescript } = await import("./typescript.js");
    _typescriptParser = parseTypescript;
  }
  return _typescriptParser;
}

export async function getPythonParser(): Promise<LanguageParser> {
  if (!_pythonParser) {
    const { parsePython } = await import("./python.js");
    _pythonParser = parsePython;
  }
  return _pythonParser;
}

export async function getGoParser(): Promise<LanguageParser> {
  if (!_goParser) {
    const { parseGo } = await import("./go.js");
    _goParser = parseGo;
  }
  return _goParser;
}

export async function getParserForExtension(
  extension: string,
): Promise<LanguageParser | null> {
  switch (extension) {
    case ".ts":
    case ".tsx":
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return getTypescriptParser();
    case ".py":
      return getPythonParser();
    case ".go":
      return getGoParser();
    default:
      return null;
  }
}
