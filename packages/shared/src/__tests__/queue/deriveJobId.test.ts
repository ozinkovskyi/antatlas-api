import { describe, it, expect } from "vitest";
import { deriveJobId } from "../../queue/deriveJobId.js";
import { JOBS } from "../../constants.js";

describe("deriveJobId — convention table (ATL-015)", () => {
  it("PROCESS_PUSH_EVENT keys on GitHub delivery UUID", () => {
    expect(deriveJobId({ jobName: JOBS.PROCESS_PUSH_EVENT, deliveryId: "del-AAA" })).toBe(
      "push_del-AAA",
    );
  });

  it("PROCESS_PR_WEBHOOK keys on GitHub delivery UUID", () => {
    expect(deriveJobId({ jobName: JOBS.PROCESS_PR_WEBHOOK, deliveryId: "del-BBB" })).toBe(
      "pr_del-BBB",
    );
  });

  it("PROCESS_CONFLUENCE_PAGE_EVENT composite key includes orgId/pageId/eventType/occurredAt", () => {
    expect(
      deriveJobId({
        jobName: JOBS.PROCESS_CONFLUENCE_PAGE_EVENT,
        orgId: "org_1",
        confluencePageId: "p1",
        eventType: "page_updated",
        occurredAt: 1735689600000,
      }),
    ).toBe("confluencePage_org_1_p1_page_updated_1735689600000");
  });

  it("INGEST_REPOS is single-flight per org", () => {
    expect(deriveJobId({ jobName: JOBS.INGEST_REPOS, orgId: "org_1" })).toBe(
      "ingestRepos_org_1",
    );
  });

  it("INGEST_CONFLUENCE is single-flight per org", () => {
    expect(deriveJobId({ jobName: JOBS.INGEST_CONFLUENCE, orgId: "org_1" })).toBe(
      "ingestConfluence_org_1",
    );
  });

  it("EXTRACT_DEPENDENCIES keys on orgId + triggerJobId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.EXTRACT_DEPENDENCIES,
        orgId: "org_1",
        triggerJobId: "j100",
      }),
    ).toBe("extractDeps_org_1_j100");
  });

  it("BUILD_ARCHITECTURE keys on orgId + triggerJobId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.BUILD_ARCHITECTURE,
        orgId: "org_1",
        triggerJobId: "j100",
      }),
    ).toBe("buildArch_org_1_j100");
  });

  it("LINK_DOCS_TO_CODE keys on orgId + triggerJobId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.LINK_DOCS_TO_CODE,
        orgId: "org_1",
        triggerJobId: "j200",
      }),
    ).toBe("linkDocs_org_1_j200");
  });

  it("COMPUTE_FRESHNESS chain-hop keys on triggerJobId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.COMPUTE_FRESHNESS,
        orgId: "org_1",
        triggerJobId: "j300",
      }),
    ).toBe("computeFreshness_org_1_j300");
  });

  it("COMPUTE_FRESHNESS targeted recompute keys on pageId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.COMPUTE_FRESHNESS,
        orgId: "org_1",
        pageId: "page_xyz",
      }),
    ).toBe("computeFreshness_org_1_page_xyz");
  });

  it("GENERATE_DOC_UPDATE_DRAFT keys on orgId + proposalId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.GENERATE_DOC_UPDATE_DRAFT,
        orgId: "org_1",
        proposalId: "prop_a",
      }),
    ).toBe("genDraft_org_1_prop_a");
  });

  it("WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE keys on orgId + proposalId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.WRITE_PROPOSAL_DRAFT_TO_CONFLUENCE,
        orgId: "org_1",
        proposalId: "prop_a",
      }),
    ).toBe("writeProposal_org_1_prop_a");
  });

  it("SEND_SLACK_ALERT keys on orgId + alertHash (content dedup)", () => {
    expect(
      deriveJobId({
        jobName: JOBS.SEND_SLACK_ALERT,
        orgId: "org_1",
        alertHash: "h1",
      }),
    ).toBe("slack_org_1_h1");
  });

  it("CLASSIFY_CHANGE keys on orgId + eventId (one per change-event row)", () => {
    expect(
      deriveJobId({
        jobName: JOBS.CLASSIFY_CHANGE,
        orgId: "org_1",
        eventId: "ev_1",
      }),
    ).toBe("classifyChange_org_1_ev_1");
  });

  it("EXTRACT_SPEC_DIFF keys on orgId + eventId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.EXTRACT_SPEC_DIFF,
        orgId: "org_1",
        eventId: "ev_1",
      }),
    ).toBe("extractSpec_org_1_ev_1");
  });

  it("EXTRACT_DOC_IN_REPO_DIFF keys on orgId + eventId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.EXTRACT_DOC_IN_REPO_DIFF,
        orgId: "org_1",
        eventId: "ev_1",
      }),
    ).toBe("extractDocDiff_org_1_ev_1");
  });

  it("POLL_ALL_REPOS_FOR_CHANGES cron keys on hourly tick", () => {
    expect(deriveJobId({ jobName: JOBS.POLL_ALL_REPOS_FOR_CHANGES, tick: 42 })).toBe(
      "pollAllRepos_42",
    );
  });

  it("GENERATE_DOCS keys on orgId + spaceId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.GENERATE_DOCS,
        orgId: "org_1",
        spaceId: "sp_X",
      }),
    ).toBe("generateDocs_org_1_sp_X");
  });

  it("NIGHTLY_FULL_SYNC cron keys on daily tick", () => {
    expect(deriveJobId({ jobName: JOBS.NIGHTLY_FULL_SYNC, tick: 7 })).toBe("nightlySync_7");
  });

  it("REAP_RETENTION cron keys on daily tick", () => {
    expect(deriveJobId({ jobName: JOBS.REAP_RETENTION, tick: 7 })).toBe(
      "reapRetention_7",
    );
  });

  // Cross-tenant safety — per feedback_multi_tenancy_invariants.
  it("two orgs with the same proposalId produce DIFFERENT jobIds (cross-tenant safety)", () => {
    const a = deriveJobId({
      jobName: JOBS.GENERATE_DOC_UPDATE_DRAFT,
      orgId: "org_A",
      proposalId: "prop_shared",
    });
    const b = deriveJobId({
      jobName: JOBS.GENERATE_DOC_UPDATE_DRAFT,
      orgId: "org_B",
      proposalId: "prop_shared",
    });
    expect(a).not.toBe(b);
  });

  // Chain-hop semantics — same chain produces same downstream keys.
  it("two chain hops from the SAME triggerJobId produce the same downstream key (restart-safe)", () => {
    const first = deriveJobId({
      jobName: JOBS.COMPUTE_FRESHNESS,
      orgId: "org_1",
      triggerJobId: "trigger-X",
    });
    const second = deriveJobId({
      jobName: JOBS.COMPUTE_FRESHNESS,
      orgId: "org_1",
      triggerJobId: "trigger-X",
    });
    expect(first).toBe(second);
  });
});
