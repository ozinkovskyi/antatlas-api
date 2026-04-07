import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import pino from "pino";
import { JOBS, computeStaleDays, scoreFromStaleDays, isScoreDowngrade, type ComputeFreshnessPayload, type FreshnessScore } from "@antatlas/shared";
import { callClaude, SUMMARY_SYSTEM_PROMPT } from "../integrations/claude.client.js";

const prisma = new PrismaClient();
const logger = pino({ name: "computeFreshness" });

export async function process(job: Job<ComputeFreshnessPayload>) {
  try {
    return await runCompute(job);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await prisma.confluenceConnection.update({
      where: { orgId: job.data.orgId },
      data: { syncStage: "done", syncFinishedAt: new Date(), syncError: message },
    }).catch(() => {});
    throw err;
  }
}

async function runCompute(job: Job<ComputeFreshnessPayload>) {
  const { orgId, pageIds } = job.data;
  logger.info({ orgId }, "Starting freshness computation");

  const pages = await prisma.confluencePage.findMany({
    where: {
      space: { orgId },
      ...(pageIds ? { id: { in: pageIds } } : {}),
    },
    include: {
      docCodeRefs: {
        include: { file: { select: { lastCommitDate: true, lastCommitSha: true, lastCommitAuthor: true, repo: { select: { name: true } } } } },
      },
      freshnessScores: { orderBy: { computedAt: "desc" }, take: 1 },
    },
  });

  const downgrades: Array<{ orgId: string; pageId: string; previousScore: string; newScore: string }> = [];
  const FRESHNESS_CONCURRENCY = 3;

  async function processPage(page: (typeof pages)[0]): Promise<void> {
    // Get all linked files with commit dates
    const linkedFiles = page.docCodeRefs
      .filter((ref) => ref.file !== null)
      .map((ref) => ref.file!);

    const docLastUpdatedAt = page.lastUpdatedAt;
    let codeLastChangedAt: Date | null = null;

    for (const file of linkedFiles) {
      if (file.lastCommitDate && (!codeLastChangedAt || file.lastCommitDate > codeLastChangedAt)) {
        codeLastChangedAt = file.lastCommitDate;
      }
    }

    let staleDays = 0;
    let score: FreshnessScore = "fresh";

    if (codeLastChangedAt && docLastUpdatedAt) {
      staleDays = computeStaleDays(codeLastChangedAt, docLastUpdatedAt);
      score = scoreFromStaleDays(staleDays);
    } else if (!codeLastChangedAt) {
      // No code linked — treat as fresh (no code to drift from)
      score = "fresh";
      staleDays = 0;
    }

    // Collect related commits (files changed after doc last updated)
    type CommitRecord = { sha: string; message: string; author: string; date: string; repoName: string };
    const relatedCommits: CommitRecord[] = [];
    if (docLastUpdatedAt) {
      for (const file of linkedFiles) {
        if (file.lastCommitDate && file.lastCommitDate > docLastUpdatedAt && file.lastCommitSha) {
          relatedCommits.push({
            sha: file.lastCommitSha,
            message: "(see GitHub for message)", // we don't store commit messages on files
            author: file.lastCommitAuthor ?? "unknown",
            date: file.lastCommitDate.toISOString(),
            repoName: file.repo.name,
          });
        }
      }
    }

    // LLM change summary for stale/dead pages
    let changeSummary: string | undefined;
    if ((score === "stale" || score === "dead") && relatedCommits.length > 0) {
      try {
        const commitLines = relatedCommits
          .slice(0, 10)
          .map((c) => `- ${c.sha.slice(0, 7)}: changes by ${c.author} on ${c.date.slice(0, 10)} (${c.repoName})`)
          .join("\n");

        changeSummary = await callClaude(
          SUMMARY_SYSTEM_PROMPT,
          `DOCUMENTATION PAGE: "${page.title}"\nCOMMITS SINCE DOC WAS LAST UPDATED:\n${commitLines}`,
        );
      } catch (err) {
        logger.warn({ err, pageId: page.id }, "Failed to generate change summary");
      }
    }

    // Track previous score for downgrade detection
    const previousScore = page.freshnessScores[0]?.score as FreshnessScore | undefined;

    // Upsert freshness score (delete old, create new for this page)
    await prisma.freshnessScore.deleteMany({ where: { pageId: page.id } });
    await prisma.freshnessScore.create({
      data: {
        orgId,
        pageId: page.id,
        score,
        staleDays,
        codeLastChangedAt,
        docLastUpdatedAt,
        relatedCommits: relatedCommits.length > 0 ? relatedCommits : undefined,
        changeSummary,
      },
    });

    // Check for score downgrade
    if (previousScore && isScoreDowngrade(previousScore, score)) {
      downgrades.push({ orgId, pageId: page.id, previousScore, newScore: score });
    }
  }

  // Process all pages in parallel batches
  for (let i = 0; i < pages.length; i += FRESHNESS_CONCURRENCY) {
    await Promise.all(pages.slice(i, i + FRESHNESS_CONCURRENCY).map(processPage));
  }

  // Dispatch Slack alerts for downgrades
  if (downgrades.length > 0) {
    const { Queue } = await import("bullmq");
    const { config } = await import("../config.js");
    const slackQueue = new Queue("slack-alerts", {
      connection: { host: config.REDIS_HOST, port: config.REDIS_PORT },
    });

    for (const d of downgrades) {
      await slackQueue.add(JOBS.SEND_SLACK_ALERT, {
        ...d,
        prNumber: 0,
        prTitle: "Nightly sync",
      });
    }
    await slackQueue.close();
  }

  await prisma.confluenceConnection.update({
    where: { orgId },
    data: { syncStage: "done", syncFinishedAt: new Date(), syncError: null },
  }).catch(() => {});

  logger.info({ orgId, pageCount: pages.length, downgrades: downgrades.length }, "Freshness computation complete");
}
