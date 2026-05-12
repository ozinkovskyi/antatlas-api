import type { SpecChangeType } from "@prisma/client";
import { parseSpec, parseSpecDetail, type SpecDetail, type SpecEndpointDetail } from "./openapi.js";

// P1.3b + P3.B.5 — spec differ.
//
// Detected change types:
//   • endpoint_added                  (non-breaking)
//   • endpoint_removed                (BREAKING)
//   • param_added                     (non-breaking)
//   • param_removed                   (non-breaking — removing optional or
//                                      previously-required-now-removed)
//   • param_required_added            (BREAKING)
//   • response_shape_changed          (BREAKING)
//   • auth_requirement_changed        (BREAKING)
//   • schema_field_added              (non-breaking)
//   • schema_field_removed            (non-breaking — removing a field
//                                      callers never relied on isn't BREAKING
//                                      from the producer side; clients that
//                                      did rely on it would treat it as
//                                      breaking, but we surface it as a
//                                      MEDIUM-severity drift signal)
//   • schema_field_type_changed       (BREAKING)
//
// Pointer convention: "METHOD /path" for endpoint-level entries
// ("GET /users/{id}"); "SchemaName.fieldName" for schema-level entries.
//
// Falls back to the lightweight endpoint-only differ when parseSpecDetail
// can't parse either side (returns at least endpoint adds/removes via the
// existing parseSpec).

export interface SpecChangeEntry {
  changeType: SpecChangeType;
  pointer: string;                                  // "GET /orders" / "User.email"
  before: Record<string, unknown> | null;           // small normalized fragment
  after: Record<string, unknown> | null;
}

export function diffSpecs(
  beforeContent: string | null,
  afterContent: string,
  path: string,
): SpecChangeEntry[] {
  const afterDetail = parseSpecDetail(afterContent, path);
  // Detail parser failed → fall back to the endpoint-only path so we still
  // emit endpoint_added/removed on a malformed-but-summarizable spec.
  if (!afterDetail) return diffEndpointsOnly(beforeContent, afterContent, path);

  const beforeDetail = beforeContent ? parseSpecDetail(beforeContent, path) : null;
  const entries: SpecChangeEntry[] = [];

  diffEndpoints(beforeDetail, afterDetail, entries);
  diffSchemas(beforeDetail, afterDetail, entries);
  return entries;
}

// ─── Endpoint-level diff ────────────────────────────────────────────────

function diffEndpoints(
  before: SpecDetail | null,
  after: SpecDetail,
  entries: SpecChangeEntry[],
): void {
  const beforeKeys = new Set(Object.keys(before?.endpoints ?? {}));
  const afterKeys = new Set(Object.keys(after.endpoints));

  // S3.1 — pair adds/removes by operationId so a path rename surfaces as a
  // single non-breaking endpoint_renamed instead of REMOVED + ADDED. Build
  // operationId → pointer maps first, then collapse matched pairs out of the
  // bare diff loops below.
  const renamedPairs = collectRenamedPairs(before, after, beforeKeys, afterKeys);
  for (const { fromKey, toKey, operationId } of renamedPairs) {
    entries.push({
      changeType: "endpoint_renamed",
      pointer: `${fromKey} → ${toKey}`,
      before: { endpoint: fromKey, operationId },
      after: { endpoint: toKey, operationId },
    });
  }
  const consumedRemoved = new Set(renamedPairs.map((p) => p.fromKey));
  const consumedAdded = new Set(renamedPairs.map((p) => p.toKey));

  // endpoint_removed
  for (const k of beforeKeys) {
    if (afterKeys.has(k) || consumedRemoved.has(k)) continue;
    entries.push({
      changeType: "endpoint_removed",
      pointer: k,
      before: { endpoint: k },
      after: null,
    });
  }

  // endpoint_added
  for (const k of afterKeys) {
    if (beforeKeys.has(k) || consumedAdded.has(k)) continue;
    entries.push({
      changeType: "endpoint_added",
      pointer: k,
      before: null,
      after: { endpoint: k },
    });
  }

  // Per-endpoint diff for keys present on both sides.
  if (!before) return;
  for (const k of beforeKeys) {
    if (!afterKeys.has(k)) continue;
    const b = before.endpoints[k]!;
    const a = after.endpoints[k]!;
    diffEndpointParams(k, b, a, entries);
    diffEndpointResponses(k, b, a, entries);
    diffEndpointAuth(k, b, a, entries);
  }
}

interface RenamedPair {
  fromKey: string;        // "GET /widgets"
  toKey: string;          // "GET /items"
  operationId: string;
}

/**
 * S3.1 — group endpoints by operationId on each side; emit a rename only when
 * an operationId appears on the removed side AND the added side with a unique
 * counterpart on each. Anything ambiguous (operationId reused twice, or only
 * on one side) is left as REMOVED/ADDED so we never eat a true breaking
 * signal by mistake.
 */
function collectRenamedPairs(
  before: SpecDetail | null,
  after: SpecDetail,
  beforeKeys: Set<string>,
  afterKeys: Set<string>,
): RenamedPair[] {
  if (!before) return [];

  const removedByOpId = new Map<string, string[]>();
  for (const k of beforeKeys) {
    if (afterKeys.has(k)) continue;
    const opId = before.endpoints[k]?.operationId;
    if (!opId) continue;
    const arr = removedByOpId.get(opId) ?? [];
    arr.push(k);
    removedByOpId.set(opId, arr);
  }
  const addedByOpId = new Map<string, string[]>();
  for (const k of afterKeys) {
    if (beforeKeys.has(k)) continue;
    const opId = after.endpoints[k]?.operationId;
    if (!opId) continue;
    const arr = addedByOpId.get(opId) ?? [];
    arr.push(k);
    addedByOpId.set(opId, arr);
  }

  const pairs: RenamedPair[] = [];
  for (const [opId, fromKeys] of removedByOpId) {
    const toKeys = addedByOpId.get(opId);
    // Strict: only collapse 1:1 pairs. n:m and 1:n stay as REMOVED+ADDED so
    // we don't quietly hide an unrelated breaking change behind a rename.
    if (fromKeys.length !== 1 || !toKeys || toKeys.length !== 1) continue;
    pairs.push({ fromKey: fromKeys[0]!, toKey: toKeys[0]!, operationId: opId });
  }
  return pairs;
}

function diffEndpointParams(
  pointer: string,
  before: SpecEndpointDetail,
  after: SpecEndpointDetail,
  entries: SpecChangeEntry[],
): void {
  const beforeReq = new Set(before.paramsRequired);
  const afterReq = new Set(after.paramsRequired);
  const beforeOpt = new Set(before.paramsOptional);
  const afterOpt = new Set(after.paramsOptional);
  const beforeAll = new Set([...beforeReq, ...beforeOpt]);
  const afterAll = new Set([...afterReq, ...afterOpt]);

  // param_added — wasn't on either list before, now exists.
  for (const p of afterAll) {
    if (!beforeAll.has(p)) {
      entries.push({
        changeType: "param_added",
        pointer: `${pointer}#${p}`,
        before: null,
        after: { endpoint: pointer, param: p, required: afterReq.has(p) },
      });
    }
  }
  // param_removed — was on either list before, not anymore.
  for (const p of beforeAll) {
    if (!afterAll.has(p)) {
      entries.push({
        changeType: "param_removed",
        pointer: `${pointer}#${p}`,
        before: { endpoint: pointer, param: p, required: beforeReq.has(p) },
        after: null,
      });
    }
  }
  // param_required_added — was optional (or absent) before, now required.
  for (const p of afterReq) {
    if (!beforeReq.has(p)) {
      entries.push({
        changeType: "param_required_added",
        pointer: `${pointer}#${p}`,
        before: { endpoint: pointer, param: p, required: false },
        after: { endpoint: pointer, param: p, required: true },
      });
    }
  }
}

function diffEndpointResponses(
  pointer: string,
  before: SpecEndpointDetail,
  after: SpecEndpointDetail,
  entries: SpecChangeEntry[],
): void {
  const statuses = new Set([
    ...Object.keys(before.responseShapes),
    ...Object.keys(after.responseShapes),
  ]);
  for (const status of statuses) {
    const b = before.responseShapes[status];
    const a = after.responseShapes[status];
    if (!b || !a) continue;                            // additions/removals are not response_shape_changed
    if (!sameStringSet(b, a)) {
      entries.push({
        changeType: "response_shape_changed",
        pointer: `${pointer}@${status}`,
        before: { endpoint: pointer, status, keys: b },
        after: { endpoint: pointer, status, keys: a },
      });
    }
  }
}

function diffEndpointAuth(
  pointer: string,
  before: SpecEndpointDetail,
  after: SpecEndpointDetail,
  entries: SpecChangeEntry[],
): void {
  if (!sameStringSet(before.authSchemes, after.authSchemes)) {
    entries.push({
      changeType: "auth_requirement_changed",
      pointer,
      before: { endpoint: pointer, authSchemes: before.authSchemes },
      after: { endpoint: pointer, authSchemes: after.authSchemes },
    });
  }
}

// ─── Schema-level diff ──────────────────────────────────────────────────

function diffSchemas(
  before: SpecDetail | null,
  after: SpecDetail,
  entries: SpecChangeEntry[],
): void {
  const beforeNames = new Set(Object.keys(before?.schemas ?? {}));
  const afterNames = new Set(Object.keys(after.schemas));
  // Schemas added/removed are surfaced via endpoint-shape changes (or the
  // schema itself isn't referenced anywhere) — we don't emit a top-level
  // "schema_added" / "schema_removed" since those don't map to BREAKING_SET.
  // Per-field diff follows.
  if (!before) return;
  for (const name of beforeNames) {
    if (!afterNames.has(name)) continue;
    const bFields = before.schemas[name]!.fields;
    const aFields = after.schemas[name]!.fields;
    const bKeys = new Set(Object.keys(bFields));
    const aKeys = new Set(Object.keys(aFields));

    for (const f of aKeys) {
      if (!bKeys.has(f)) {
        entries.push({
          changeType: "schema_field_added",
          pointer: `${name}.${f}`,
          before: null,
          after: { schema: name, field: f, type: aFields[f]! },
        });
      }
    }
    for (const f of bKeys) {
      if (!aKeys.has(f)) {
        entries.push({
          changeType: "schema_field_removed",
          pointer: `${name}.${f}`,
          before: { schema: name, field: f, type: bFields[f]! },
          after: null,
        });
      }
    }
    // schema_field_type_changed — same field name, different type string.
    for (const f of bKeys) {
      if (!aKeys.has(f)) continue;
      if (bFields[f] !== aFields[f]) {
        entries.push({
          changeType: "schema_field_type_changed",
          pointer: `${name}.${f}`,
          before: { schema: name, field: f, type: bFields[f]! },
          after: { schema: name, field: f, type: aFields[f]! },
        });
      }
    }
  }
}

// ─── Endpoint-only fallback ─────────────────────────────────────────────

function diffEndpointsOnly(
  beforeContent: string | null,
  afterContent: string,
  path: string,
): SpecChangeEntry[] {
  const after = parseSpec(afterContent, path);
  if (!after) return [];
  const before = beforeContent ? parseSpec(beforeContent, path) : null;
  const beforeEps = new Set(before?.endpoints ?? []);
  const afterEps = new Set(after.endpoints);
  const entries: SpecChangeEntry[] = [];
  for (const ep of beforeEps) {
    if (!afterEps.has(ep)) entries.push({
      changeType: "endpoint_removed", pointer: ep,
      before: { endpoint: ep }, after: null,
    });
  }
  for (const ep of afterEps) {
    if (!beforeEps.has(ep)) entries.push({
      changeType: "endpoint_added", pointer: ep,
      before: null, after: { endpoint: ep },
    });
  }
  return entries;
}

function sameStringSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  for (const v of b) if (!setA.has(v)) return false;
  return true;
}
