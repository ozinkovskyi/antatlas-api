import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import {
  decrypt,
  SendSlackAlertPayloadSchema,
  type SendSlackAlertPayload,
} from "@antatlas/shared";
import { config } from "../config.js";
import { sendSlackMessage } from "../integrations/slack.client.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("sendSlackAlert");

export async function process(job: Job<SendSlackAlertPayload>) {
  const logger = sharedLogger("sendSlackAlert", job);
  SendSlackAlertPayloadSchema.parse(job.data); // ATL-016
  const { orgId, pageId, previousScore, newScore, prNumber, prTitle } = job.data;
  logger.info({ orgId, pageId, newScore }, "Sending Slack alert");

  const slackConn = await prisma.slackConnection.findUnique({ where: { orgId } });
  if (!slackConn) {
    logger.info({ orgId }, "No Slack connection configured, skipping alert");
    return;
  }

  const [page, confluenceConn, freshnessRow] = await Promise.all([
    prisma.confluencePage.findUniqueOrThrow({
      where: { id: pageId },
      select: { title: true, confluencePageId: true },
    }),
    prisma.confluenceConnection.findUnique({
      where: { orgId },
      select: { siteUrl: true },
    }),
    prisma.freshnessScore.findFirst({
      where: { pageId, orgId },
      orderBy: { computedAt: "desc" },
      select: { changeSummary: true, staleDays: true },
    }),
  ]);

  const siteUrl = confluenceConn?.siteUrl ?? "";
  const webhookUrl = decrypt(slackConn.webhookUrl, config.ENCRYPTION_KEY);

  await sendSlackMessage(webhookUrl, {
    pageTitle: page.title,
    pageUrl: `${siteUrl}/wiki/spaces/${page.confluencePageId}`,
    newScore,
    prNumber,
    prTitle,
    prUrl: `#${prNumber}`,
    changeSummary: freshnessRow?.changeSummary ?? null,
    staleDays: freshnessRow?.staleDays ?? 0,
  });

  logger.info({ orgId, pageId, previousScore, newScore }, "Slack alert sent");
}
