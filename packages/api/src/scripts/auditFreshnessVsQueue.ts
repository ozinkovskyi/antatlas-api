// One-off audit: prove (or disprove) that the Freshness page and the Review
// Queue ever overlap. Counts FreshnessScore rows per match status to confirm
// computeFreshness.ts:126-131 only ever writes scores for trusted matches.

import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const orgs = await prisma.organization.findMany({
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" },
  });

  for (const org of orgs) {
    const [scoreCount, scoresByMatchStatus, drafts] = await Promise.all([
      prisma.freshnessScore.count({ where: { orgId: org.id } }),
      // For each FreshnessScore row, look up the page's docSource → match → status.
      prisma.$queryRaw<Array<{ status: string | null; n: bigint }>>`
        SELECT m.status::text as status, COUNT(*)::bigint as n
        FROM "FreshnessScore" fs
        JOIN "ConfluencePage" cp ON cp.id = fs."pageId"
        LEFT JOIN "DocCodeMatch" m ON m."docSourceId" = cp."docSourceId" AND m."orgId" = ${org.id}
        WHERE fs."orgId" = ${org.id}
        GROUP BY m.status
      `,
      // Confluence pages in draft state.
      prisma.confluencePage.count({
        where: { space: { orgId: org.id }, status: "draft" },
      }),
    ]);

    console.log(`\n=== ${org.name} (${org.id}) ===`);
    console.log(`  FreshnessScore rows total:  ${scoreCount}`);
    console.log(`  Confluence pages in draft:  ${drafts}`);
    console.log(`  FreshnessScore by underlying match status:`);
    if (scoresByMatchStatus.length === 0) {
      console.log(`    (none)`);
    } else {
      for (const row of scoresByMatchStatus) {
        console.log(`    ${row.status ?? "<null match>"}: ${row.n}`);
      }
    }
  }

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
