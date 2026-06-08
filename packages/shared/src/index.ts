// Constants
export * from "./constants.js";

// Pricing (Claude per-call cost estimation in micro-USD)
export * from "./pricing.js";

// Errors
export * from "./errors.js";

// Org membership
export * from "./orgMemberRole.js";

// Doc providers (ADR-001)
export * from "./docProviders/types.js";
export * from "./docProviders/footer.js";

// Utils
export * from "./utils/crypto.js";
export * from "./utils/dates.js";
export * from "./utils/matchSignals.js";
export * from "./utils/classifyPath.js";
export * from "./utils/structuralFingerprint.js";
export * from "./utils/commitKind.js";
export * from "./utils/stripCodeFences.js";
export * from "./utils/processInfo.js";
export * from "./utils/codeowners.js";
export * from "./utils/sourcesFooter.js";

// Feature toggles (ADR-004)
export * from "./featureToggles/registry.js";
export * from "./featureToggles/resolve.js";
export type * from "./featureToggles/types.js";

// Matching
export * from "./matching/match_decision_engine.js";
export * from "./matching/matchReview.js";
export * from "./matching/freshnessEligibility.js";
export * from "./matching/queueBuckets.js";
export * from "./matching/docFreshness.js";
export * from "./matching/persistDocFreshness.js";
export * from "./matching/persistMatchDecision.js";
export * from "./matching/docUpdateProposal.js";
export * from "./matching/decideFreshnessFromEvents.js";
export * from "./matching/orgConfig.js";

// Sync
export * from "./sync/reapStuckSyncs.js";
export * from "./sync/reapStuckProposals.js";
export * from "./sync/reapRetention.js";

// Refresh lifecycle (ADR-006 / ATL-055) — single owner of refresh
// chain state. Reads + writes `sync_jobs` only; ConfluenceConnection.sync*
// columns are dropped in ATL-058. Routes (ATL-056) and workers (ATL-057)
// migrate to call this module.
export * from "./refresh/index.js";

// Integrations (C1 — moved from worker so API and worker share one client)
export * from "./integrations/withEphemeralFetch.js";
export * from "./integrations/confluence.client.js";

// Types
export type * from "./types/api.js";
export type * from "./types/db.js";
export type * from "./types/github.js";
export type * from "./types/confluence.js";
// ATL-016 — `types/jobs.ts` deleted; payload types now derived via z.infer
// from the schemas/ tree below.

// Logging (ATL-014) — shared pino factory + redact rules + per-request
// context primitives. Imported by api, worker, future mcp per ADR-005.
export * from "./logging/index.js";

// Queue (ATL-046) — boundary wrapper for every BullMQ `queue.add()`.
// One chokepoint resolves parentRequestId from request / parentJob /
// explicit; producers (api + worker) MUST go through `enqueue(...)`.
export * from "./queue/index.js";

// Schemas (ATL-016) — Zod boundary validation. Every job payload,
// webhook body, and external SDK response parses through `Schema.parse()`
// at the consumer entry. Strict on internal (job payloads), permissive
// on external (webhooks, SDK responses) — drift surface tuned per domain.
export * from "./schemas/index.js";
