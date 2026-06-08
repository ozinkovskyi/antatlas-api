// ATL-016 — Barrel re-export for all job-payload schemas.
//
// Coverage: every JOB class with a payload interface in the prior
// `packages/shared/src/types/jobs.ts` (deleted in the same PR) has a
// schema here. Schemas use `.strict()` so producer/consumer drift fails
// loudly at the consumer's `Schema.parse(job.data)` entry.
//
// Payload-less jobs documented but not schematized:
//   - POLL_ALL_REPOS_FOR_CHANGES (cron, accepts Job<unknown>)
//   - REAP_RETENTION (cron, accepts Job<unknown>)
//   - NIGHTLY_FULL_SYNC (cron, no payload)
// Their handlers accept `Job` directly and ignore `job.data`.

export * from "./ingestRepos.schema.js";
export * from "./ingestConfluence.schema.js";
export * from "./extractDependencies.schema.js";
export * from "./buildArchitecture.schema.js";
export * from "./linkDocsToCode.schema.js";
export * from "./computeFreshness.schema.js";
export * from "./generateDocUpdateDraft.schema.js";
export * from "./writeProposalDraftToConfluence.schema.js";
export * from "./processPushEvent.schema.js";
export * from "./processPRWebhook.schema.js";
export * from "./processConfluencePageEvent.schema.js";
export * from "./classifyChange.schema.js";
export * from "./extractSpecDiff.schema.js";
export * from "./extractDocInRepoDiff.schema.js";
export * from "./sendSlackAlert.schema.js";
export * from "./generateDocs.schema.js";
