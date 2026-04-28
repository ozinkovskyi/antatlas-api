import type { SignalType } from "@prisma/client";

// Canonical, ordered list of every SignalType the backend emits. Frontend mirrors
// this in antatlas-app/src/data/types.ts; the assertion below makes Prisma drift
// fail at type-check time instead of at runtime in the UI panel.
export const SIGNAL_TYPES = [
  "repo_name",
  "repo_url",
  "service_name",
  "spec_endpoint",
  "spec_schema",
  "operation_id",
  "codeowners",
  "file_path",
  "package_name",
  "doc_link",
  "manual_override",
  "system_generated",
  "llm_semantic_support",
] as const;

type SignalTypeLiteral = (typeof SIGNAL_TYPES)[number];
type AssertSameUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
// Will fail to compile if Prisma's SignalType enum drifts from SIGNAL_TYPES above.
const _assertSignalTypesMatchPrisma: AssertSameUnion<SignalTypeLiteral, SignalType> = true;
void _assertSignalTypesMatchPrisma;

export const WEAK_EVIDENCE_SIGNAL_TYPES: ReadonlySet<SignalType> = new Set<SignalType>([
  "llm_semantic_support",
]);

export function isWeakEvidence(type: SignalType): boolean {
  return WEAK_EVIDENCE_SIGNAL_TYPES.has(type);
}

export function canAutoLink(signals: ReadonlyArray<Pick<{ type: SignalType }, "type">>): boolean {
  if (signals.length === 0) return false;
  return signals.some((s) => !WEAK_EVIDENCE_SIGNAL_TYPES.has(s.type));
}
