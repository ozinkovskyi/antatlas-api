// One-off audit script: surfaces the data behind the "14 vs 0" reconciliation
// gap between the Freshness page count and the Review Queue total.
//
// Run from packages/api with:
//   pnpm exec tsx --env-file=../../.env src/scripts/auditQueueBuckets.ts
//
// For each org, prints:
//   - DocCodeMatch row count by status
//   - ConfluencePage count without any DocCodeMatch (the "unlinked" bucket)
//   - Total pages with DocSource (queue-eligible universe)

import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const orgs = await prisma.organization.findMany({
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" },
  });

  for (const org of orgs) {
    const [byStatus, totalPages, pagesWithoutMatch] = await Promise.all([
      prisma.docCodeMatch.groupBy({
        by: ["status"],
        where: { orgId: org.id },
        _count: { _all: true },
      }),
      prisma.confluencePage.count({
        where: { space: { orgId: org.id }, docSourceId: { not: null } },
      }),
      prisma.confluencePage.count({
        where: {
          space: { orgId: org.id },
          docSourceId: { not: null },
          docSource: { matches: { none: {} } },
        },
      }),
    ]);

    const statusMap: Record<string, number> = {};
    for (const row of byStatus) statusMap[row.status] = row._count._all;

    const needsReview = statusMap["needs_review"] ?? 0;
    const unmapped = statusMap["unmapped"] ?? 0;
    const autoLinked = statusMap["auto_linked"] ?? 0;
    const confirmed = statusMap["confirmed"] ?? 0;
    const rejected = statusMap["rejected"] ?? 0;
    const deferred = statusMap["deferred"] ?? 0;
    const totalMatches = needsReview + unmapped + autoLinked + confirmed + rejected + deferred;

    console.log(`\n=== org: ${org.name} (${org.id}) ===`);
    console.log(`  Confluence pages with DocSource:    ${totalPages}`);
    console.log(`  Pages without DocCodeMatch row:     ${pagesWithoutMatch}  ← "unlinked"`);
    console.log(`  DocCodeMatch rows total:            ${totalMatches}`);
    console.log(`    auto_linked:    ${autoLinked}    (trusted, hidden from queue)`);
    console.log(`    confirmed:      ${confirmed}    (trusted, hidden from queue)`);
    console.log(`    needs_review:   ${needsReview}    ← Review Queue default tab`);
    console.log(`    unmapped:       ${unmapped}    ← Engine couldn't pick target`);
    console.log(`    rejected:       ${rejected}`);
    console.log(`    deferred:       ${deferred}`);
    console.log("");
    console.log(`  Reconciliation:`);
    console.log(`    Freshness "needs_review" approx (matched): ${needsReview + unmapped}`);
    console.log(`    Freshness "needs_review" max (incl. unlinked priority): ${needsReview + unmapped + pagesWithoutMatch}`);
    console.log(`    Review Queue current default tab: ${needsReview}`);
    console.log(`    Gap: ${needsReview + unmapped + pagesWithoutMatch - needsReview} (heuristic + unmapped)`);
  }

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
