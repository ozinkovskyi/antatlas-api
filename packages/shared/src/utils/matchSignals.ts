import type { SignalType } from "@prisma/client";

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
