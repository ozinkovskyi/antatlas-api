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
