// One-off: synthesize the push-event chain for the cc_api commit
// d75e4090… so the F3 pipeline can run end-to-end against real data.
//
// Why this exists: the GitHub App webhook isn't reaching this AntAtlas
// instance right now (zero RepoChangeEvent rows with source='push' or
// 'pr_merge' in the DB). To demonstrate the F3 workflow, we manually
// inject what the webhook would have created, then enqueue
// LINK_DOCS_TO_CODE so the running worker chains: link → compute →
// proposal → drafter.
//
// Strictly a demo / dev tool. Do not run in production.

import { PrismaClient } from "@prisma/client";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import { JOBS, QUEUES, parseCommitKind } from "@antatlas/shared";
import { config } from "../src/config.js";

const COMMIT_SHA = "d75e4090bacb64b1d692e158b991402a59901c0b";
const COMMIT_HEADLINE = "add /api/test/ping no-auth health endpoint for workflow testing";
const AUTHOR_LOGIN = "ozinkovskyi";
const AUTHORED_AT = new Date("2026-05-13T14:59:13.000Z");

const CHANGED_FILES: { path: string; changeKind: "added" | "modified" }[] = [
  { path: "routes/index.js", changeKind: "modified" },
  { path: "routes/testRouter.js", changeKind: "added" },
];

async function main() {
  const prisma = new PrismaClient();
  const redis = new IORedis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    maxRetriesPerRequest: null,
  });
  const llmQueue = new Queue(QUEUES.LLM_ANALYSIS, { connection: redis });

  try {
    const repo = await prisma.repository.findFirstOrThrow({
      where: { fullName: "ozinkovskyi/cc_api" },
    });
    console.log(`✓ Found repo ${repo.fullName} (id=${repo.id}, orgId=${repo.orgId})`);

    // 1) Upsert the RepoChangeEvent — same shape processPushEvent would.
    const event = await prisma.repoChangeEvent.upsert({
      where: {
        orgId_repoId_commitSha: {
          orgId: repo.orgId,
          repoId: repo.id,
          commitSha: COMMIT_SHA,
        },
      },
      create: {
        orgId: repo.orgId,
        repoId: repo.id,
        commitSha: COMMIT_SHA,
        ref: "refs/heads/main",
        parentSha: null,
        authorLogin: AUTHOR_LOGIN,
        authoredAt: AUTHORED_AT,
        source: "push",
        prNumber: null,
        commitKind: parseCommitKind(COMMIT_HEADLINE),
        commitHeadline: COMMIT_HEADLINE,
      },
      update: {},
      select: { id: true },
    });
    console.log(`✓ RepoChangeEvent upserted (id=${event.id})`);

    // 2) Insert per-file ChangedFileSignal rows. We categorize "routes/*"
    //    as the api category since these are HTTP route definitions, with
    //    weight 1.0 — the strongest non-spec signal. classifyChange's real
    //    classifyPath() logic would pick this up similarly.
    let signalsCreated = 0;
    for (const file of CHANGED_FILES) {
      const result = await prisma.changedFileSignal.upsert({
        where: { eventId_filePath: { eventId: event.id, filePath: file.path } },
        create: {
          orgId: repo.orgId,
          eventId: event.id,
          filePath: file.path,
          changeKind: file.changeKind,
          category: "api",
          weight: 1.0,
        },
        update: {},
        select: { id: true },
      });
      if (result.id) signalsCreated++;
    }
    console.log(`✓ ${signalsCreated} ChangedFileSignal row(s) upserted`);

    // 3) Find docs matched to this repo so we can target the re-link.
    const matches = await prisma.docCodeMatch.findMany({
      where: { repoId: repo.id, orgId: repo.orgId },
      select: { id: true, status: true, docSource: { select: { title: true } } },
    });
    console.log(`✓ ${matches.length} match(es) attached to this repo:`);
    for (const m of matches) {
      console.log(`    – ${m.docSource.title} [${m.status}]`);
    }

    // 4) Enqueue LINK_DOCS_TO_CODE for the org. The running worker will
    //    re-evaluate matches, then chain to computeFreshness, which
    //    invokes maybeCreateProposal on any stale transition, which
    //    enqueues GENERATE_DOC_UPDATE_DRAFT (B2). docBodyToLLM was just
    //    flipped to true so the drafter won't abstain on consent.
    await llmQueue.add(JOBS.LINK_DOCS_TO_CODE, { orgId: repo.orgId });
    console.log(`✓ Enqueued LINK_DOCS_TO_CODE for org ${repo.orgId}`);

    console.log(`
Now run the worker (if it isn't running):
  set -a && source .env && set +a && pnpm dev:worker

Then watch:
  – Worker logs for "drafter.run finished"
  – SELECT status, "draftError", "draftBody" IS NOT NULL AS has_draft
      FROM doc_update_proposals
     WHERE "matchId" IN (${matches.map((m) => `'${m.id}'`).join(", ")})
     ORDER BY "createdAt" DESC LIMIT 5;
`);
  } finally {
    await prisma.$disconnect();
    await llmQueue.close();
    await redis.quit();
  }
}

main().catch((err) => {
  console.error("Simulator failed:", err);
  process.exit(1);
});
