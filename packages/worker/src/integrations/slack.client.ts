export interface SlackAlertData {
  pageTitle: string;
  pageUrl: string;
  newScore: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  changeSummary: string | null;
  staleDays: number;
}

export async function sendSlackMessage(webhookUrl: string, data: SlackAlertData): Promise<void> {
  const scoreEmoji: Record<string, string> = {
    drifting: "🔶",
    stale: "🔴",
    dead: "💀",
  };
  const emoji = scoreEmoji[data.newScore] ?? "📄";

  const resp = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: `${emoji} Documentation drift detected`,
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text:
              `*<${data.pageUrl}|${data.pageTitle}>* is now *${data.newScore}*\n` +
              `Triggered by <${data.prUrl}|PR #${data.prNumber}: ${data.prTitle}>\n` +
              (data.changeSummary ? `_${data.changeSummary}_` : ""),
          },
        },
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: `${data.staleDays} days since doc was last updated`,
            },
          ],
        },
      ],
    }),
  });

  if (!resp.ok) {
    throw new Error(`Slack webhook returned ${resp.status}: ${await resp.text()}`);
  }
}

// P3.C.3 — internal ops summary posted to OPS_SLACK_WEBHOOK_URL during the
// retention reaper dry-run window. Distinct from the customer-facing drift
// alert above: this is for engineers watching the rollout, not customer
// channels. Format keeps every per-table count visible so a misconfigured
// TTL can be caught in one glance.

export interface RetentionSweepSummaryData {
  orgId: string;
  dryRun: boolean;
  durationMs: number;
  counts: {
    repoChangeEvent: number;
    trailEvent: number;
    sourceFetchAudit: number;
    matchDecisionLog: number;
  };
}

export async function sendRetentionSweepSummary(
  webhookUrl: string,
  data: RetentionSweepSummaryData,
): Promise<void> {
  const total =
    data.counts.repoChangeEvent +
    data.counts.trailEvent +
    data.counts.sourceFetchAudit +
    data.counts.matchDecisionLog;
  const headline = data.dryRun
    ? `🧪 Retention DRY-RUN — would have deleted ${total} row${total === 1 ? "" : "s"}`
    : `🧹 Retention sweep — deleted ${total} row${total === 1 ? "" : "s"}`;

  const resp = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: headline,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: `*${headline}*\norg: \`${data.orgId}\`` } },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*RepoChangeEvent*\n${data.counts.repoChangeEvent}` },
            { type: "mrkdwn", text: `*TrailEvent*\n${data.counts.trailEvent}` },
            { type: "mrkdwn", text: `*SourceFetchAudit*\n${data.counts.sourceFetchAudit}` },
            { type: "mrkdwn", text: `*MatchDecisionLog*\n${data.counts.matchDecisionLog}` },
          ],
        },
        {
          type: "context",
          elements: [{ type: "mrkdwn", text: `Sweep took ${data.durationMs}ms` }],
        },
      ],
    }),
  });

  if (!resp.ok) {
    throw new Error(`Slack webhook returned ${resp.status}: ${await resp.text()}`);
  }
}
