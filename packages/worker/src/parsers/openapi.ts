import YAML from "yaml";

// Minimum-viable OpenAPI/Swagger summarizer.
//
// Goal: extract just enough symbols from a spec file to drive signal matching
// in collectSpecSignals — endpoint paths, schema names, operationIds. We do
// NOT validate the spec or build a full AST: any malformed file degrades to
// `null` and the ingestion path silently skips it.
//
// Both OpenAPI 3.x (components.schemas) and Swagger 2.0 (definitions) are
// covered. JSON and YAML inputs are both supported.

export interface SpecSummary {
  title: string | null;
  version: string | null;
  endpoints: string[];
  schemas: string[];
  operationIds: string[];
}

const HTTP_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "trace",
]);

export function isLikelySpecPath(path: string): boolean {
  const lower = path.toLowerCase();
  // Match common conventions: openapi.yaml, swagger.json, openapi/v1.yaml, api/openapi.yaml
  if (/(?:^|\/)(openapi|swagger)\.(?:ya?ml|json)$/.test(lower)) return true;
  if (/(?:^|\/)[\w-]*\.openapi\.(?:ya?ml|json)$/.test(lower)) return true;
  if (/(?:^|\/)[\w-]*-(?:openapi|swagger)\.(?:ya?ml|json)$/.test(lower)) return true;
  return false;
}

export function parseSpec(content: string, path: string): SpecSummary | null {
  const lower = path.toLowerCase();
  const isJson = lower.endsWith(".json");
  let doc: unknown;
  try {
    doc = isJson ? JSON.parse(content) : YAML.parse(content);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object") return null;
  const root = doc as Record<string, unknown>;

  // Heuristic: only treat the file as a spec if it has the structural marker
  // we depend on. Avoids picking up arbitrary YAML/JSON files that happen to
  // be named "openapi.yaml" but contain something else.
  const hasOpenapi = typeof root.openapi === "string";
  const hasSwagger = typeof root.swagger === "string";
  const hasPaths = root.paths && typeof root.paths === "object";
  if (!hasOpenapi && !hasSwagger && !hasPaths) return null;

  const info = (root.info ?? {}) as Record<string, unknown>;
  const title = typeof info.title === "string" ? info.title : null;
  const version = typeof info.version === "string" ? info.version : null;

  const paths = (root.paths ?? {}) as Record<string, unknown>;
  const endpoints: string[] = [];
  const operationIds: string[] = [];
  for (const [pathKey, pathItem] of Object.entries(paths)) {
    if (typeof pathKey !== "string" || !pathKey.startsWith("/")) continue;
    endpoints.push(pathKey);
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const [method, op] of Object.entries(pathItem as Record<string, unknown>)) {
      if (!HTTP_METHODS.has(method.toLowerCase())) continue;
      if (!op || typeof op !== "object") continue;
      const opId = (op as Record<string, unknown>).operationId;
      if (typeof opId === "string" && opId.length > 0) {
        operationIds.push(opId);
      }
    }
  }

  // OpenAPI 3.x → components.schemas; Swagger 2.0 → definitions.
  const components = (root.components ?? {}) as Record<string, unknown>;
  const schemasObj =
    (components.schemas as Record<string, unknown> | undefined) ??
    (root.definitions as Record<string, unknown> | undefined) ??
    {};
  const schemas = Object.keys(schemasObj).filter((k) => typeof k === "string" && k.length > 0);

  return {
    title,
    version,
    endpoints: dedupe(endpoints),
    schemas: dedupe(schemas),
    operationIds: dedupe(operationIds),
  };
}

function dedupe(xs: string[]): string[] {
  return Array.from(new Set(xs));
}
