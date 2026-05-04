import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  sendSlackMessage,
  sendRetentionSweepSummary,
  type SlackAlertData,
  type RetentionSweepSummaryData,
} from "../../integrations/slack.client.js";

// Direct unit tests for the Slack webhook helpers. The job-level tests
// (reapRetentionJob, sendSlackAlert) verify that these functions are
// CALLED correctly; this file verifies what they SEND — the actual JSON
// payload shape Slack receives. Without this, a refactor that breaks
// the block format slips past CI even with the orchestration tests
// green.

const WEBHOOK = "https://hooks.slack.com/services/T0/B0/abc";

function mockFetchOk() {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ ok: true }), { status: 200 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function mockFetchErr(status: number, body = "rate_limited") {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(body, { status, statusText: "Bad" }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sendSlackMessage — customer-facing drift alert", () => {
  beforeEach(() => vi.clearAllMocks());

  const baseAlert: SlackAlertData = {
    pageTitle: "Payments API",
    pageUrl: "https://acme.atlassian.net/wiki/spaces/API/pages/123",
    newScore: "stale",
    prNumber: 42,
    prTitle: "Refactor charge handler",
    prUrl: "https://github.com/acme/api/pull/42",
    changeSummary: "Renamed /charge to /charges",
    staleDays: 18,
  };

  it("POSTs JSON to the supplied webhook URL", async () => {
    const fetchMock = mockFetchOk();
    await sendSlackMessage(WEBHOOK, baseAlert);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(WEBHOOK);
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
  });

  it("includes the page title, PR number, and change summary in the rendered blocks", async () => {
    const fetchMock = mockFetchOk();
    await sendSlackMessage(WEBHOOK, baseAlert);

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body) as {
      text: string;
      blocks: Array<{ type: string; text?: { text: string }; elements?: unknown[] }>;
    };
    const sectionText = body.blocks[0]!.text!.text;
    expect(sectionText).toContain("Payments API");
    expect(sectionText).toContain("PR #42");
    expect(sectionText).toContain("Refactor charge handler");
    expect(sectionText).toContain("Renamed /charge to /charges");
    // Stale-days lives in the context block at the bottom.
    const contextEl = body.blocks[1]!.elements as Array<{ text: string }>;
    expect(contextEl[0]!.text).toContain("18 days");
  });

  it("emoji adjusts to score: stale=🔴, drifting=🔶, dead=💀, fallback=📄", async () => {
    const cases: Array<[SlackAlertData["newScore"], string]> = [
      ["stale", "🔴"],
      ["drifting", "🔶"],
      ["dead", "💀"],
      ["unknown" as SlackAlertData["newScore"], "📄"],
    ];
    for (const [score, emoji] of cases) {
      const fetchMock = mockFetchOk();
      await sendSlackMessage(WEBHOOK, { ...baseAlert, newScore: score });
      const body = JSON.parse(fetchMock.mock.calls[0]![1].body) as { text: string };
      expect(body.text).toContain(emoji);
    }
  });

  it("omits the change summary line when changeSummary is null (no '_undefined_' artifacts)", async () => {
    const fetchMock = mockFetchOk();
    await sendSlackMessage(WEBHOOK, { ...baseAlert, changeSummary: null });
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body) as {
      blocks: Array<{ text?: { text: string } }>;
    };
    const sectionText = body.blocks[0]!.text!.text;
    expect(sectionText).not.toMatch(/undefined|null/i);
    expect(sectionText).not.toContain("__"); // no empty italics
  });

  it("throws when the webhook responds non-2xx (caller's error handler runs)", async () => {
    mockFetchErr(429, "rate_limited");
    await expect(sendSlackMessage(WEBHOOK, baseAlert)).rejects.toThrow(
      /429.*rate_limited/,
    );
  });
});

describe("sendRetentionSweepSummary — P3.C.3 ops alert", () => {
  beforeEach(() => vi.clearAllMocks());

  const baseSummary: RetentionSweepSummaryData = {
    orgId: "org-acme",
    dryRun: false,
    durationMs: 1234,
    counts: {
      repoChangeEvent: 12,
      trailEvent: 3,
      sourceFetchAudit: 8,
      matchDecisionLog: 0,
    },
  };

  it("POSTs JSON to the supplied ops webhook URL", async () => {
    const fetchMock = mockFetchOk();
    await sendRetentionSweepSummary(WEBHOOK, baseSummary);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(WEBHOOK);
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
  });

  it("dryRun=true headline says 'DRY-RUN' and 'would have deleted'; dryRun=false says 'sweep' and 'deleted'", async () => {
    const dry = mockFetchOk();
    await sendRetentionSweepSummary(WEBHOOK, { ...baseSummary, dryRun: true });
    const dryBody = JSON.parse(dry.mock.calls[0]![1].body) as { text: string };
    expect(dryBody.text).toMatch(/DRY-RUN/);
    expect(dryBody.text).toMatch(/would have deleted/);

    vi.unstubAllGlobals();

    const real = mockFetchOk();
    await sendRetentionSweepSummary(WEBHOOK, { ...baseSummary, dryRun: false });
    const realBody = JSON.parse(real.mock.calls[0]![1].body) as { text: string };
    expect(realBody.text).not.toMatch(/DRY-RUN/);
    expect(realBody.text).not.toMatch(/would have deleted/);
    expect(realBody.text).toMatch(/Retention sweep/);
    expect(realBody.text).toMatch(/deleted/);
  });

  it("totalises counts across the four tables in the headline (operator can scan a single number)", async () => {
    const fetchMock = mockFetchOk();
    await sendRetentionSweepSummary(WEBHOOK, baseSummary);
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body) as { text: string };
    // 12 + 3 + 8 + 0 = 23
    expect(body.text).toContain("23");
  });

  it("singular vs plural row noun in the headline (1 row vs N rows)", async () => {
    const one = mockFetchOk();
    await sendRetentionSweepSummary(WEBHOOK, {
      ...baseSummary,
      counts: { repoChangeEvent: 1, trailEvent: 0, sourceFetchAudit: 0, matchDecisionLog: 0 },
    });
    const oneBody = JSON.parse(one.mock.calls[0]![1].body) as { text: string };
    expect(oneBody.text).toMatch(/1 row\b/);
    expect(oneBody.text).not.toMatch(/1 rows/);

    vi.unstubAllGlobals();

    const five = mockFetchOk();
    await sendRetentionSweepSummary(WEBHOOK, {
      ...baseSummary,
      counts: { repoChangeEvent: 5, trailEvent: 0, sourceFetchAudit: 0, matchDecisionLog: 0 },
    });
    const fiveBody = JSON.parse(five.mock.calls[0]![1].body) as { text: string };
    expect(fiveBody.text).toMatch(/5 rows/);
  });

  it("includes the orgId in the rendered section block (so operator can map sweep → customer)", async () => {
    const fetchMock = mockFetchOk();
    await sendRetentionSweepSummary(WEBHOOK, baseSummary);
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body) as {
      blocks: Array<{ text?: { text: string } }>;
    };
    const sectionText = body.blocks[0]!.text!.text;
    expect(sectionText).toContain("org-acme");
  });

  it("renders each per-table count as its own field block (so operator can see the breakdown)", async () => {
    const fetchMock = mockFetchOk();
    await sendRetentionSweepSummary(WEBHOOK, baseSummary);
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body) as {
      blocks: Array<{ type: string; fields?: Array<{ text: string }> }>;
    };
    const fieldsBlock = body.blocks.find((b) => b.type === "section" && Array.isArray(b.fields));
    expect(fieldsBlock).toBeDefined();
    const allFieldText = fieldsBlock!.fields!.map((f) => f.text).join("\n");
    expect(allFieldText).toContain("RepoChangeEvent");
    expect(allFieldText).toContain("12");
    expect(allFieldText).toContain("TrailEvent");
    expect(allFieldText).toContain("3");
    expect(allFieldText).toContain("SourceFetchAudit");
    expect(allFieldText).toContain("8");
    expect(allFieldText).toContain("MatchDecisionLog");
    // 0 deletes still shows as "0" — operator can confirm the table was checked.
    expect(allFieldText).toMatch(/MatchDecisionLog\*?\n?\s*0/);
  });

  it("includes durationMs in the context footer block", async () => {
    const fetchMock = mockFetchOk();
    await sendRetentionSweepSummary(WEBHOOK, baseSummary);
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body) as {
      blocks: Array<{ type: string; elements?: Array<{ text: string }> }>;
    };
    const contextBlock = body.blocks.find((b) => b.type === "context");
    expect(contextBlock).toBeDefined();
    expect(contextBlock!.elements![0]!.text).toContain("1234ms");
  });

  it("throws when the ops webhook responds non-2xx (caller's outer try/catch runs)", async () => {
    mockFetchErr(500, "internal_error");
    await expect(sendRetentionSweepSummary(WEBHOOK, baseSummary)).rejects.toThrow(
      /500.*internal_error/,
    );
  });
});
