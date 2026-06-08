// Ops alerts — fire-and-forget Slack notifications for system-level
// events that operators need to know about but that don't fit the
// retention-sweep / drift-alert per-org channels. Today this surface
// has one event: deploy-skew between API and worker.
//
// Dedupe model: in-process, single-key. We only fire one alert per
// distinct (apiSha, workerSha) pair. When SHAs return to match, the
// dedupe key resets so re-occurrence is alertable. This means an API
// restart resets the dedupe (acceptable trade-off — restart is rare,
// and a fresh process should re-fire if skew is still present).

import { createLogger } from "@antatlas/shared";
import { config } from "../config.js";

const logger = createLogger("opsAlerts");

let lastSkewKey: string | null = null;

interface DeploySkewPayload {
  apiSha: string;
  workerSha: string;
  observedAt: Date;
}

/**
 * Reset the dedupe key when SHAs return to match. Called by the health
 * route on every observed match — cheap.
 */
export function resetDeploySkewDedupe(): void {
  lastSkewKey = null;
}

/**
 * Post a Slack alert about API/worker SHA mismatch. No-op when
 * OPS_SLACK_WEBHOOK_URL is unset or when this exact pair has already
 * been alerted in the current episode.
 *
 * Fire-and-forget: never throws, never blocks the caller.
 */
export function notifyDeploySkew(p: DeploySkewPayload): void {
  const webhookUrl = config.OPS_SLACK_WEBHOOK_URL;
  if (!webhookUrl) return;

  const key = `${p.apiSha}::${p.workerSha}`;
  if (lastSkewKey === key) return;
  lastSkewKey = key;

  const payload = {
    text: `⚠️ Deploy skew detected — api gitSha ${p.apiSha} ≠ worker gitSha ${p.workerSha}`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Deploy skew detected*\nAPI and worker on different git SHAs. The worker's auto-restart watchdog (if enabled) will fire after its tolerance window; otherwise the lagging side needs a manual restart.`,
        },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*API SHA*\n\`${p.apiSha}\`` },
          { type: "mrkdwn", text: `*Worker SHA*\n\`${p.workerSha}\`` },
          { type: "mrkdwn", text: `*Observed at*\n${p.observedAt.toISOString()}` },
          {
            type: "mrkdwn",
            text:
              "*Runbook*\n" +
              "<https://github.com/ozinkovskyi/antatlas-api/blob/main/docs/backlog/deploy-skew-handling.md|deploy-skew-handling.md>",
          },
        ],
      },
    ],
  };

  // Do not await — the caller is an HTTP handler and must not be
  // blocked on an outbound Slack call. Errors are logged, not thrown.
  void fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch((err: unknown) => {
    // ATL-048: swapped from console.warn to the structured logger so
    // REDACT_PATHS applies. Caller is still un-awaited; logger.warn is
    // synchronous-non-throwing per pino contract.
    logger.warn(
      {
        err,
        apiSha: p.apiSha,
        workerSha: p.workerSha,
      },
      "Slack POST failed",
    );
  });
}
