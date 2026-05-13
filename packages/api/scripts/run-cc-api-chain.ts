// One-off: drive the cc_api freshness → proposal → drafter chain
// directly in-process, bypassing the worker's BullMQ queue.
//
// Why bypass: the worker's BullMQ has some pre-existing corrupt job
// data (intermittent "Bad control character in JSON" + a couple legacy
// linkDocsToCode pages that hit malformed Claude output). Those cause
// queue-level noise that masks the F3 outcome. Running the chain
// in-process here makes the result deterministic and inspectable.

import { PrismaClient } from "@prisma/client";
import {
  maybeCreateProposal,
  persistDocFreshnessFromDecision,
  decideFreshnessFromEvents,
  isFreshnessEligible,
  resolveFreshnessConfig,
} from "@antatlas/shared";
import { commitKindMultiplier } from "@antatlas/shared";

import {
  generateDocUpdateDraft,
  makeDrafterContext,
  type PageBodyFetcher,
} from "../../worker/src/jobs/generateDocUpdateDraft.js";
import { InMemoryTokenLedger } from "../../worker/src/jobs/proposalDrafterUtils.js";
import {
  getValidToken,
  getPageContent,
  withEphemeralFetch,
} from "@antatlas/shared";
import {
  callClaude as callClaudeReal,
} from "../../worker/src/integrations/claude.client.js";

const ORG_ID = "32a1d3f1-e683-40d7-8605-93ff3f0d3c20";
const PAGE_IDS = [
  "4f146e6b-501b-4c2a-b440-b99160f34c1a", // cc_api Page 2 test (drifting)
  "78968afc-a8e8-478e-a042-bd03a5e336a6", // cc_api — Technical Documentation (stale)
];

// Lightweight console-shaped logger so the script doesn't depend on pino
// (not a direct api-package dep). Matches the shape generateDocUpdateDraft
// expects: { info, warn }.
const logger = {
  info: (obj: object, msg?: string) => console.log("INFO ", msg ?? "", obj),
  warn: (obj: object, msg?: string) => console.warn("WARN ", msg ?? "", obj),
};

async function main() {
  const prisma = new PrismaClient();

  try {
    const settings = await prisma.organizationSettings.findUnique({ where: { orgId: ORG_ID } });
    const cfg = resolveFreshnessConfig(settings ?? null);

    for (const pageId of PAGE_IDS) {
      console.log(`\n────────────────────────────────────────`);
      console.log(`Processing page ${pageId}`);
      console.log(`────────────────────────────────────────`);

      const page = await prisma.confluencePage.findUniqueOrThrow({
        where: { id: pageId },
        select: {
          id: true,
          title: true,
          docSourceId: true,
          lastUpdatedAt: true,
          status: true,
        },
      });

      if (!page.docSourceId) {
        console.log(`  ✗ Page has no docSourceId — skipping`);
        continue;
      }

      const match = await prisma.docCodeMatch.findFirst({
        where: { orgId: ORG_ID, docSourceId: page.docSourceId },
        orderBy: { decidedAt: "desc" },
        select: { id: true, status: true, score: true, repoId: true, specId: true },
      });
      if (!match || !isFreshnessEligible(match.status)) {
        console.log(`  ✗ No eligible match — skipping`);
        continue;
      }
      console.log(`  ✓ Match ${match.id} (status=${match.status})`);

      // Pull relevant events.
      const events = await prisma.repoChangeEvent.findMany({
        where: {
          repoId: match.repoId!,
          authoredAt: { gt: page.lastUpdatedAt! },
        },
        select: {
          id: true,
          authoredAt: true,
          commitKind: true,
          commitHeadline: true,
          authorLogin: true,
          fileSignals: { select: { weight: true, category: true } },
        },
        orderBy: { authoredAt: "desc" },
        take: 100,
      });

      const relevantEvents = events
        .map((e) => {
          let topWeight = 0;
          for (const sig of e.fileSignals) {
            const effective = cfg.categoryWeights[sig.category] ?? sig.weight;
            if (effective > topWeight) topWeight = effective;
          }
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const kindMult = commitKindMultiplier(e.commitKind as any);
          return { eventId: e.id, authoredAt: e.authoredAt, effectiveWeight: topWeight * kindMult };
        })
        .filter((e) => e.effectiveWeight >= cfg.relevanceThreshold);

      console.log(`  ✓ ${relevantEvents.length} relevant event(s) over threshold`);

      const decision = decideFreshnessFromEvents({
        matchStatus: match.status,
        hasTarget: !!(match.repoId || match.specId),
        lastDocUpdateAt: page.lastUpdatedAt,
        relevantEvents,
        breakingSpecSignals: [],
        driftingMaxDays: cfg.driftingMaxDays,
        evergreen: false,
      });
      console.log(`  ✓ Decision: state=${decision.state}, reason="${decision.reason}"`);

      // Persist freshness (this also writes the transition).
      const newState = await persistDocFreshnessFromDecision(prisma, {
        orgId: ORG_ID,
        docSourceId: page.docSourceId,
        matchId: match.id,
        decision,
      });
      if (!newState) {
        console.log(`  ✗ Persist returned null — done`);
        continue;
      }

      // Create proposal if state is drift.
      const proposalResult = await maybeCreateProposal(prisma, {
        orgId: ORG_ID,
        matchId: match.id,
        docSourceId: page.docSourceId,
        previousState: null,
        newState: newState.state,
        changeSummary: null,
        relatedEventIds: newState.evidenceEventIds ?? [],
      });
      console.log(`  → maybeCreateProposal: reason=${proposalResult.reason}`);
      if (proposalResult.reason !== "created" || !proposalResult.created) {
        continue;
      }
      const proposalId = proposalResult.created.id;
      console.log(`  ✓ Proposal ${proposalId} created (triggeringState=${newState.state})`);

      // Drafter (only on stale).
      if (newState.state !== "stale") {
        console.log(`  ⊘ State is "${newState.state}", drafter only runs on "stale" — skipping`);
        continue;
      }

      console.log(`  → Running drafter in-process…`);
      const fetcher: PageBodyFetcher = {
        async fetchPageBody({ orgId, confluencePageId, jobId }) {
          const conn = await getValidToken(orgId);
          return withEphemeralFetch(
            {
              orgId,
              jobId,
              jobName: "generate-doc-update-draft",
              provider: "confluence",
              resource: confluencePageId,
            },
            () => getPageContent(conn.cloudId, confluencePageId, conn.token),
            (raw) => raw ?? null,
          );
        },
      };
      const ctx = makeDrafterContext({
        prisma,
        fetcher,
        callClaude: callClaudeReal,
        ledger: new InMemoryTokenLedger(),
        now: () => new Date(),
        logger,
      });
      const outcome = await generateDocUpdateDraft(ctx, proposalId);
      console.log(`  ✓ Drafter outcome: ${JSON.stringify(outcome, null, 2)}`);
    }

    console.log(`\n=== Final state ===`);
    const proposals = await prisma.docUpdateProposal.findMany({
      where: {
        matchId: {
          in: [
            "6d4e4460-e6bc-4f68-be38-38ccf419eb47",
            "fc83a89c-2e9b-4ee9-80d5-c12327b613bf",
          ],
        },
      },
      select: {
        id: true,
        status: true,
        triggeringState: true,
        draftError: true,
        draftedAt: true,
        draftModel: true,
      },
      orderBy: { createdAt: "desc" },
    });
    console.table(proposals);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("Chain run failed:", err);
  process.exit(1);
});
