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

// P3.B.5 — richer spec parse used only by diffSpecs. Captures structured
// per-endpoint params (required vs optional), response shape (top-level
// keys per status), auth schemes, and per-schema field types so we can
// detect the four breaking-change categories beyond endpoint_removed.
//
// Why a second parser: parseSpec above feeds collectSpecSignals (matcher
// signals — only need names). A diff needs structure. Keeping them
// separate avoids bloating the matcher path with unused fields and lets
// the diff parser fail closed on shape it doesn't recognize.

export interface SpecEndpointDetail {
  method: string;                                       // lowercase
  path: string;                                         // "/users/{id}"
  /** S3.1 — operationId is the rename anchor. Two endpoints sharing an
   *  operationId across a diff are treated as a renamed pair, NOT a
   *  removed+added pair. `null` when the spec author didn't declare one. */
  operationId: string | null;
  paramsRequired: string[];                             // sorted, deduped
  paramsOptional: string[];                             // sorted, deduped
  /** Map status code → top-level response-body keys (sorted). Captures
   *  schema shape change without storing schema bodies. */
  responseShapes: Record<string, string[]>;
  /** Sorted, deduped names of security schemes this endpoint requires.
   *  Empty array = no auth (or auth not specified at endpoint level). */
  authSchemes: string[];
}

export interface SpecSchemaDetail {
  /** Map field name → type string ("string", "integer", "object", "array",
   *  "$ref:#/Foo", or "unknown"). */
  fields: Record<string, string>;
}

export interface SpecDetail {
  endpoints: Record<string, SpecEndpointDetail>;       // key: "GET /users/{id}"
  schemas: Record<string, SpecSchemaDetail>;
}

export function parseSpecDetail(content: string, path: string): SpecDetail | null {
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

  const hasOpenapi = typeof root.openapi === "string";
  const hasSwagger = typeof root.swagger === "string";
  const hasPaths = root.paths && typeof root.paths === "object";
  if (!hasOpenapi && !hasSwagger && !hasPaths) return null;

  const endpoints: Record<string, SpecEndpointDetail> = {};
  const paths = (root.paths ?? {}) as Record<string, unknown>;
  for (const [pathKey, pathItem] of Object.entries(paths)) {
    if (typeof pathKey !== "string" || !pathKey.startsWith("/")) continue;
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const [method, opRaw] of Object.entries(pathItem as Record<string, unknown>)) {
      const m = method.toLowerCase();
      if (!HTTP_METHODS.has(m)) continue;
      if (!opRaw || typeof opRaw !== "object") continue;
      const op = opRaw as Record<string, unknown>;

      const required: string[] = [];
      const optional: string[] = [];
      const params = Array.isArray(op.parameters) ? (op.parameters as unknown[]) : [];
      for (const pRaw of params) {
        if (!pRaw || typeof pRaw !== "object") continue;
        const p = pRaw as Record<string, unknown>;
        const name = typeof p.name === "string" ? p.name : null;
        if (!name) continue;
        if (p.required === true) required.push(name);
        else optional.push(name);
      }

      const responseShapes: Record<string, string[]> = {};
      const responses = (op.responses ?? {}) as Record<string, unknown>;
      for (const [status, respRaw] of Object.entries(responses)) {
        const keys = extractResponseTopLevelKeys(respRaw);
        if (keys !== null) responseShapes[status] = keys;
      }

      const authSchemes = extractAuthSchemes(op.security);

      const opIdRaw = op.operationId;
      endpoints[`${m.toUpperCase()} ${pathKey}`] = {
        method: m,
        path: pathKey,
        operationId: typeof opIdRaw === "string" && opIdRaw.length > 0 ? opIdRaw : null,
        paramsRequired: sortDedupe(required),
        paramsOptional: sortDedupe(optional),
        responseShapes,
        authSchemes,
      };
    }
  }

  const schemas: Record<string, SpecSchemaDetail> = {};
  const components = (root.components ?? {}) as Record<string, unknown>;
  const schemaSource =
    (components.schemas as Record<string, unknown> | undefined) ??
    (root.definitions as Record<string, unknown> | undefined) ??
    {};
  for (const [schemaName, schemaRaw] of Object.entries(schemaSource)) {
    if (typeof schemaName !== "string" || !schemaName) continue;
    const fields = extractSchemaFields(schemaRaw);
    if (fields !== null) schemas[schemaName] = { fields };
  }

  return { endpoints, schemas };
}

/** Extract top-level keys of a response body schema. Returns sorted unique
 *  field names, or null if the response has no parseable body schema. */
function extractResponseTopLevelKeys(respRaw: unknown): string[] | null {
  if (!respRaw || typeof respRaw !== "object") return null;
  const resp = respRaw as Record<string, unknown>;

  // OpenAPI 3.x: response.content[mediaType].schema.properties
  const content = (resp.content ?? {}) as Record<string, unknown>;
  for (const mediaType of Object.values(content)) {
    if (!mediaType || typeof mediaType !== "object") continue;
    const schema = (mediaType as Record<string, unknown>).schema;
    const keys = extractSchemaTopLevelKeys(schema);
    if (keys) return keys;
  }
  // Swagger 2.0: response.schema.properties
  const schema = resp.schema;
  const keys = extractSchemaTopLevelKeys(schema);
  return keys;
}

function extractSchemaTopLevelKeys(schema: unknown): string[] | null {
  if (!schema || typeof schema !== "object") return null;
  const s = schema as Record<string, unknown>;
  // Inline object
  if (s.properties && typeof s.properties === "object") {
    return sortDedupe(Object.keys(s.properties as Record<string, unknown>));
  }
  // Array of items — surface "[]" as the only "key"; differs cleanly from
  // an object schema and detects array→object switches.
  if (s.type === "array") {
    return ["[]"];
  }
  // $ref — surface the ref target as the sentinel; we don't follow refs
  // for shape comparison, but two different refs read as a shape change.
  if (typeof s.$ref === "string") {
    return [`$ref:${s.$ref}`];
  }
  return null;
}

function extractAuthSchemes(security: unknown): string[] {
  if (!Array.isArray(security)) return [];
  const out: string[] = [];
  for (const entry of security) {
    if (!entry || typeof entry !== "object") continue;
    for (const k of Object.keys(entry as Record<string, unknown>)) {
      out.push(k);
    }
  }
  return sortDedupe(out);
}

function extractSchemaFields(schemaRaw: unknown): Record<string, string> | null {
  if (!schemaRaw || typeof schemaRaw !== "object") return null;
  const s = schemaRaw as Record<string, unknown>;
  const props = s.properties;
  if (!props || typeof props !== "object") return {};
  const fields: Record<string, string> = {};
  for (const [field, defRaw] of Object.entries(props as Record<string, unknown>)) {
    if (typeof field !== "string") continue;
    fields[field] = describeFieldType(defRaw);
  }
  return fields;
}

function describeFieldType(defRaw: unknown): string {
  if (!defRaw || typeof defRaw !== "object") return "unknown";
  const d = defRaw as Record<string, unknown>;
  if (typeof d.$ref === "string") return `$ref:${d.$ref}`;
  if (typeof d.type === "string") return d.type;
  return "unknown";
}

function sortDedupe(xs: string[]): string[] {
  return Array.from(new Set(xs)).sort();
}
