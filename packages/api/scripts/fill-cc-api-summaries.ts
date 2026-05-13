// Fill `changeSummary` on the two cc_api proposals so the dashboard's
// "explain why" text appears. Uses produceSummary against real Claude,
// falls back to the deterministic builder on failure.

import { PrismaClient } from "@prisma/client";
import { produceSummary } from "../../worker/src/jobs/freshnessSummary.js";
import {
  callClaude,
  SUMMARY_SYSTEM_PROMPT,
} from "../../worker/src/integrations/claude.client.js";

const PROPOSAL_IDS = [
  "6254f4c7-18e7-49a3-a1fc-1c3dffb24d0a", // drifting
  "e2841229-f009-48e0-a0bd-8df2796b4c37", // stale (recreated after 100KB cap bump)
];

async function main() {
  const prisma = new PrismaClient();
  try {
    for (const proposalId of PROPOSAL_IDS) {
      const proposal = await prisma.docUpdateProposal.findUniqueOrThrow({
        where: { id: proposalId },
        include: { docSource: { select: { title: true } } },
      });

      const docState = await prisma.docFreshnessState.findFirst({
        where: { orgId: proposal.orgId, docSourceId: proposal.docSourceId },
        select: { state: true, evidenceEventIds: true, evidenceSignalIds: true },
      });
      const eventIds = docState?.evidenceEventIds ?? [];
      const signalIds = docState?.evidenceSignalIds ?? [];

      const [events, signals, match] = await Promise.all([
        prisma.repoChangeEvent.findMany({
          where: { id: { in: eventIds } },
          select: { id: true, commitHeadline: true, authorLogin: true, authoredAt: true },
        }),
        prisma.specChangeSignal.findMany({
          where: { id: { in: signalIds } },
          select: { id: true, changeType: true, pointer: true, before: true, after: true },
        }),
        prisma.docCodeMatch.findUniqueOrThrow({
          where: { id: proposal.matchId },
          select: { status: true, score: true },
        }),
      ]);

      const result = await produceSummary(
        {
          events,
          signals: signals.map((s) => ({
            id: s.id,
            changeType: s.changeType,
            pointer: s.pointer,
            before: s.before as Record<string, unknown> | null,
            after: s.after as Record<string, unknown> | null,
          })),
          docTitle: proposal.docSource.title,
          freshnessState: docState?.state ?? "stale",
          matchStatus: match.status,
          matchScore: match.score,
        },
        { callClaude, systemPrompt: SUMMARY_SYSTEM_PROMPT, noLLMMode: false },
      );

      await prisma.docUpdateProposal.update({
        where: { id: proposalId },
        data: { changeSummary: result.summary },
      });
      console.log(
        `✓ ${proposalId} (${proposal.docSource.title}) — fromLLM=${result.fromLLM}, len=${result.summary.length}`,
      );
      console.log(`  preview: ${result.summary.slice(0, 200).replace(/\n/g, " ")}…`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("Summary fill failed:", err);
  process.exit(1);
});
