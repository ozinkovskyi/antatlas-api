import type { SpecChangeType } from "@prisma/client";
import { parseSpec } from "./openapi.js";

// P1.3b — minimal viable spec differ.
//
// **Scope and limitations.** This MVP relies on `parseSpec` which extracts
// only endpoint paths, schema names, and operationIds. It can therefore
// detect:
//   • endpoint_added       — non-breaking
//   • endpoint_removed     — BREAKING
//
// It CANNOT yet detect:
//   • param_added / param_removed / param_required_added
//   • response_shape_changed
//   • auth_requirement_changed
//   • schema_field_added / schema_field_removed / schema_field_type_changed
//
// Those need a richer parser that captures per-endpoint params, response
// shapes, and schema fields. Tracked as a follow-up. The breaking-set
// (BREAKING_SPEC_CHANGES in shared/constants) still recognizes them so
// when the parser ships, no algorithm changes are needed downstream.

export interface SpecChangeEntry {
  changeType: SpecChangeType;
  pointer: string;                                  // "GET /orders" etc.
  before: Record<string, unknown> | null;           // small normalized fragment
  after: Record<string, unknown> | null;
}

/**
 * Diff two spec contents at a given repo-relative path. Returns a flat list
 * of SpecChangeEntry rows ready to persist as SpecChangeSignal.
 *
 * @param beforeContent  Raw spec content at parent SHA. Pass `null` if there
 *                       was no prior version (e.g., new spec — every endpoint
 *                       is treated as endpoint_added).
 * @param afterContent   Raw spec content at the event SHA.
 * @param path           Repo-relative path (used for parser format detection).
 * @returns              Empty array if either side fails to parse and there's
 *                       nothing meaningful to compare. Caller decides whether
 *                       to log/skip on degenerate cases.
 */
export function diffSpecs(
  beforeContent: string | null,
  afterContent: string,
  path: string,
): SpecChangeEntry[] {
  const after = parseSpec(afterContent, path);
  if (!after) return [];                             // afterSha spec broken — skip

  const before = beforeContent ? parseSpec(beforeContent, path) : null;
  const beforeEndpoints = new Set(before?.endpoints ?? []);
  const afterEndpoints = new Set(after.endpoints);

  const entries: SpecChangeEntry[] = [];

  // endpoint_removed: in before, not in after
  for (const ep of beforeEndpoints) {
    if (!afterEndpoints.has(ep)) {
      entries.push({
        changeType: "endpoint_removed",
        pointer: ep,
        before: { endpoint: ep },
        after: null,
      });
    }
  }

  // endpoint_added: in after, not in before
  for (const ep of afterEndpoints) {
    if (!beforeEndpoints.has(ep)) {
      entries.push({
        changeType: "endpoint_added",
        pointer: ep,
        before: null,
        after: { endpoint: ep },
      });
    }
  }

  return entries;
}
