// ATL-015 — Deterministic BullMQ jobId derivation per job class.
//
// Goal: every `.add()` callsite passes `opts.jobId = deriveJobId({ ... })`
// so BullMQ's built-in dedup wins these races without code-level locking:
//
//   - GitHub webhook retry (GitHub re-delivers on non-2xx for ~1h) →
//     same `push:${deliveryId}` → second enqueue is a no-op.
//   - User double-click on "Sync now" → same `ingestRepos:${orgId}` →
//     second enqueue is a no-op (single-flight per org).
//   - Operator `pnpm dev:restart` mid-chain → re-enqueued chain hops
//     compute the same `triggerJobId`-keyed jobId → downstream dedups.
//
// Design (see project_job_dedup_keys.md):
//   - Discriminated union on `jobName` so TypeScript forces every
//     callsite to supply exactly the identity fields the formula needs.
//   - Every per-org key includes `orgId` to prevent cross-tenant
//     collisions; trust boundary is the explicit key, not UUID randomness.
//   - Webhook entrypoints are pre-auth so they use the provider's
//     delivery UUID instead of orgId.
//   - Lock-busy re-enqueues in runWithOrgLock.ts append `:retry${N}` so
//     legitimate backoff retries don't dedup against themselves.

import { JOBS } from "../constants.js";

export type JobIdIdentity =
  | { jobName: typeof JOBS.PROCESS_PUSH_EVENT;                  deliveryId: string }
  | { jobName: typeof JOBS.PROCESS_PR_WEBHOOK;                  deliveryId: string }
  | {
      jobName: typeof JOBS.PROCESS_CONFLUENCE_PAGE_EVENT;
      orgId: string;
      confluencePageId: string;
      eventType: string;
      occurredAt: number;
    }
  | { jobName: typeof JOBS.INGEST_REPOS;                        orgId: string }
  | { jobName: typeof JOBS.INGEST_CONFLUENCE;                   orgId: string }
  | { jobName: typeof JOBS.EXTRACT_DEPENDENCIES;                orgId: string; triggerJobId: string }
  | { jobName: typeof JOBS.BUILD_ARCHITECTURE;                  orgId: string; triggerJobId: string }
  | { jobName: typeof JOBS.LINK_DOCS_TO_CODE;                   orgId: string; triggerJobId: string }
  // computeFreshness has two callsite shapes — chain hop (triggerJobId)
  // and targeted single-page recompute (pageId). Different formulas to
  // avoid collisions between the org-wide chain hop and a targeted edit.
  | { jobName: typeof JOBS.COMPUTE_FRESHNESS;                   orgId: string; triggerJobId: string }
  | { jobName: typeof JOBS.COMPUTE_FRESHNESS;                   orgId: string; pageId: string }
  | { jobName: typeof JOBS.GENERATE_DOC_UPDATE_DRAFT;           orgId: string; proposalId: string }
  | { jobName: typeof JOBS.WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE;  orgId: string; proposalId: string }
  | { jobName: typeof JOBS.SEND_SLACK_ALERT;                    orgId: string; alertHash: string }
  | { jobName: typeof JOBS.CLASSIFY_CHANGE;                     orgId: string; eventId: string }
  | { jobName: typeof JOBS.EXTRACT_SPEC_DIFF;                   orgId: string; eventId: string }
  | { jobName: typeof JOBS.EXTRACT_DOC_IN_REPO_DIFF;            orgId: string; eventId: string }
  // Cron: hourly bucket so within-hour double-fires dedup.
  | { jobName: typeof JOBS.POLL_ALL_REPOS_FOR_CHANGES;          tick: number }
  | { jobName: typeof JOBS.GENERATE_DOCS;                       orgId: string; spaceId: string }
  // Nightly full sync — daily bucket.
  | { jobName: typeof JOBS.NIGHTLY_FULL_SYNC;                   tick: number }
  // Retention reaper — daily bucket.
  | { jobName: typeof JOBS.REAP_RETENTION;                      tick: number };

export function deriveJobId(id: JobIdIdentity): string {
  switch (id.jobName) {
    case JOBS.PROCESS_PUSH_EVENT:
      return `push:${id.deliveryId}`;
    case JOBS.PROCESS_PR_WEBHOOK:
      return `pr:${id.deliveryId}`;
    case JOBS.PROCESS_CONFLUENCE_PAGE_EVENT:
      return `confluencePage:${id.orgId}:${id.confluencePageId}:${id.eventType}:${id.occurredAt}`;
    case JOBS.INGEST_REPOS:
      return `ingestRepos:${id.orgId}`;
    case JOBS.INGEST_CONFLUENCE:
      return `ingestConfluence:${id.orgId}`;
    case JOBS.EXTRACT_DEPENDENCIES:
      return `extractDeps:${id.orgId}:${id.triggerJobId}`;
    case JOBS.BUILD_ARCHITECTURE:
      return `buildArch:${id.orgId}:${id.triggerJobId}`;
    case JOBS.LINK_DOCS_TO_CODE:
      return `linkDocs:${id.orgId}:${id.triggerJobId}`;
    case JOBS.COMPUTE_FRESHNESS:
      // Discriminate the two computeFreshness shapes by which identity
      // field was supplied. `pageId` → targeted; otherwise chain hop.
      return "pageId" in id
        ? `computeFreshness:${id.orgId}:${id.pageId}`
        : `computeFreshness:${id.orgId}:${id.triggerJobId}`;
    case JOBS.GENERATE_DOC_UPDATE_DRAFT:
      return `genDraft:${id.orgId}:${id.proposalId}`;
    case JOBS.WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE:
      return `writeProposal:${id.orgId}:${id.proposalId}`;
    case JOBS.SEND_SLACK_ALERT:
      return `slack:${id.orgId}:${id.alertHash}`;
    case JOBS.CLASSIFY_CHANGE:
      return `classifyChange:${id.orgId}:${id.eventId}`;
    case JOBS.EXTRACT_SPEC_DIFF:
      return `extractSpec:${id.orgId}:${id.eventId}`;
    case JOBS.EXTRACT_DOC_IN_REPO_DIFF:
      return `extractDocDiff:${id.orgId}:${id.eventId}`;
    case JOBS.POLL_ALL_REPOS_FOR_CHANGES:
      return `pollAllRepos:${id.tick}`;
    case JOBS.GENERATE_DOCS:
      return `generateDocs:${id.orgId}:${id.spaceId}`;
    case JOBS.NIGHTLY_FULL_SYNC:
      return `nightlySync:${id.tick}`;
    case JOBS.REAP_RETENTION:
      return `reapRetention:${id.tick}`;
  }
}
