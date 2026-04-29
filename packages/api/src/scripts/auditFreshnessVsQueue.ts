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
    const scoreCount = await prisma.freshnessScore.count({
      where: { orgId: org.id },
    });

    // Pull every FreshnessScore row joined to its page → docSource → match,
    // then bucket by match.status (or "<no match>" / "<page has no docSource>").
    const rows = await prisma.freshnessScore.findMany({
      where: { orgId: org.id },
      select: {
        pageId: true,
        page: {
          select: {
            docSourceId: true,
            docSource: {
              select: {
                matches: {
                  where: { orgId: org.id },
                  select: { status: true },
                },
              },
            },
          },
        },
      },
    });

    const byStatus = new Map<string, number>();
    for (const r of rows) {
      let key: string;
      if (!r.page?.docSourceId) key = "<page has no docSource>";
      else {
        const matches = r.page.docSource?.matches ?? [];
        if (matches.length === 0) key = "<no DocCodeMatch>";
        else key = matches[0].status;
      }
      byStatus.set(key, (byStatus.get(key) ?? 0) + 1);
    }

    const drafts = await prisma.confluencePage.count({
      where: { space: { orgId: org.id }, status: "draft" },
    });

    const totalPages = await prisma.confluencePage.count({
      where: { space: { orgId: org.id } },
    });

    const pagesWithoutDocSource = await prisma.confluencePage.count({
      where: { space: { orgId: org.id }, docSourceId: null },
    });

    console.log(`\n=== ${org.name} (${org.id}) ===`);
    console.log(`  Confluence pages total:     ${totalPages}`);
    console.log(`  Confluence pages in draft:  ${drafts}`);
    console.log(`  Pages with NO docSource:    ${pagesWithoutDocSource}`);
    console.log(`  FreshnessScore rows total:  ${scoreCount}`);
    console.log(`  FreshnessScore by underlying match status:`);
    if (byStatus.size === 0) {
      console.log(`    (none)`);
    } else {
      for (const [status, n] of [...byStatus.entries()].sort()) {
        console.log(`    ${status}: ${n}`);
      }
    }
  }

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
