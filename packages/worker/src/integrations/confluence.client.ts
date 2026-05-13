// C1 — Moved to @antatlas/shared so the API package can call getValidToken
// + getPageContent for the proposal-detail route. This shim keeps every
// existing worker import path working; new code should import from
// "@antatlas/shared" directly.
//
// Token-refresh config (CONFLUENCE_CLIENT_ID/SECRET, ENCRYPTION_KEY) is
// read from process.env inside the shared module. The worker's config.ts
// (Zod-validated at startup) still owns the contract; this shim merely
// forwards.
export {
  getValidToken,
  listSpaces,
  listPages,
  getPageContent,
  searchPageByTitle,
  createPage,
  updatePage,
} from "@antatlas/shared";
