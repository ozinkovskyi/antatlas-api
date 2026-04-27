// Re-export the shared implementation. Kept here so existing worker imports
// (and the test that mocks "../../matching/persistMatchDecision.js") continue
// to resolve. The single source of truth lives in @antatlas/shared.
export {
  persistMatchDecision,
  persistInTx,
  SignalsSnapshotSchema,
  type PersistInput,
  type PersistResult,
  type SignalsSnapshot,
  type SignalForPersistence,
} from "@antatlas/shared";
