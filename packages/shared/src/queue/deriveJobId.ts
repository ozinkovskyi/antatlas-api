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
//   - Lock-busy re-enqueues in runWithOrgLock.ts append `_retry${N}` so
//     legitimate backoff retries don't dedup against themselves.
//
// Separator chosen: `_` (NOT `:`). BullMQ 5.x explicitly rejects custom
// jobIds containing `:` at runtime (Job.validateOptions throws
// "Custom Id cannot contain :") because `:` is BullMQ's internal Redis
// key delimiter (`bull:<queue>:<jobId>`). The convention memo's `:`-style
// table was theoretical; we ship `_` in practice. Bug fixed 2026-06-08
// after the live "GitHub 0% forever" incident.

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

// BullMQ 5.x rejects custom jobIds containing `:` at runtime (see header
// note). Caller-supplied identity fields (triggerJobId, alertHash,
// eventId, deliveryId) could still carry `:` and slip through the
// formula concatenation — sanitize at the boundary so a single rogue
// caller can't blank-page the chain again. Replace each `:` with `_`
// after composition. Deterministic 1:1 mapping → dedup semantics
// preserved.
function sanitizeJobId(s: string): string {
  return s.includes(":") ? s.replace(/:/g, "_") : s;
}

export function deriveJobId(id: JobIdIdentity): string {
  return sanitizeJobId(deriveJobIdRaw(id));
}

function deriveJobIdRaw(id: JobIdIdentity): string {
  switch (id.jobName) {
    case JOBS.PROCESS_PUSH_EVENT:
      return `push_${id.deliveryId}`;
    case JOBS.PROCESS_PR_WEBHOOK:
      return `pr_${id.deliveryId}`;
    case JOBS.PROCESS_CONFLUENCE_PAGE_EVENT:
      return `confluencePage_${id.orgId}_${id.confluencePageId}_${id.eventType}_${id.occurredAt}`;
    case JOBS.INGEST_REPOS:
      return `ingestRepos_${id.orgId}`;
    case JOBS.INGEST_CONFLUENCE:
      return `ingestConfluence_${id.orgId}`;
    case JOBS.EXTRACT_DEPENDENCIES:
      return `extractDeps_${id.orgId}_${id.triggerJobId}`;
    case JOBS.BUILD_ARCHITECTURE:
      return `buildArch_${id.orgId}_${id.triggerJobId}`;
    case JOBS.LINK_DOCS_TO_CODE:
      return `linkDocs_${id.orgId}_${id.triggerJobId}`;
    case JOBS.COMPUTE_FRESHNESS:
      // Discriminate the two computeFreshness shapes by which identity
      // field was supplied. `pageId` → targeted; otherwise chain hop.
      return "pageId" in id
        ? `computeFreshness_${id.orgId}_${id.pageId}`
        : `computeFreshness_${id.orgId}_${id.triggerJobId}`;
    case JOBS.GENERATE_DOC_UPDATE_DRAFT:
      return `genDraft_${id.orgId}_${id.proposalId}`;
    case JOBS.WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE:
      return `writeProposal_${id.orgId}_${id.proposalId}`;
    case JOBS.SEND_SLACK_ALERT:
      return `slack_${id.orgId}_${id.alertHash}`;
    case JOBS.CLASSIFY_CHANGE:
      return `classifyChange_${id.orgId}_${id.eventId}`;
    case JOBS.EXTRACT_SPEC_DIFF:
      return `extractSpec_${id.orgId}_${id.eventId}`;
    case JOBS.EXTRACT_DOC_IN_REPO_DIFF:
      return `extractDocDiff_${id.orgId}_${id.eventId}`;
    case JOBS.POLL_ALL_REPOS_FOR_CHANGES:
      return `pollAllRepos_${id.tick}`;
    case JOBS.GENERATE_DOCS:
      return `generateDocs_${id.orgId}_${id.spaceId}`;
    case JOBS.NIGHTLY_FULL_SYNC:
      return `nightlySync_${id.tick}`;
    case JOBS.REAP_RETENTION:
      return `reapRetention_${id.tick}`;
  }
}
