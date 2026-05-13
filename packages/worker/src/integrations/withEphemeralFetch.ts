// C1 — Moved to @antatlas/shared so the API package can ephemerally fetch
// content for the proposal-detail route via the same audited gateway. This
// shim keeps every existing worker import path working; new code should
// import from "@antatlas/shared" directly.
export {
  withEphemeralFetch,
  type SourceFetchContext,
} from "@antatlas/shared";
