import { describe, it, expect } from "vitest";
import { deriveJobId } from "../../queue/deriveJobId.js";
import { JOBS } from "../../constants.js";

// Defensive sanitizer — caller-supplied identity fields could contain `:`
// (BullMQ 5.x's reserved Redis key delimiter). One regression in
// `freshness.ts` shipped `triggerJobId: "freshness-refresh-catchup:<hour>"`
// after the formula-side fix and broke the chain again. Sanitize at the
// boundary so the next slip can't blank-page the dashboard.
describe("deriveJobId — sanitize colons in caller-supplied identity fields", () => {
  it("replaces : with _ in triggerJobId", () => {
    expect(
      deriveJobId({
        jobName: JOBS.COMPUTE_FRESHNESS,
        orgId: "org_1",
        triggerJobId: "freshness-refresh-catchup:1234",
      }),
    ).toBe("computeFreshness_org_1_freshness-refresh-catchup_1234");
  });

  it("replaces : with _ in alertHash", () => {
    expect(
      deriveJobId({
        jobName: JOBS.SEND_SLACK_ALERT,
        orgId: "org_1",
        alertHash: "h:1:2",
      }),
    ).toBe("slack_org_1_h_1_2");
  });

  it("never emits a `:` regardless of input", () => {
    const out = deriveJobId({
      jobName: JOBS.PROCESS_CONFLUENCE_PAGE_EVENT,
      orgId: "o:1",
      confluencePageId: "p:2",
      eventType: "x:y",
      occurredAt: 1,
    });
    expect(out).not.toContain(":");
  });
});
