// Shared seed/teardown for B5.11+ worker integration tests.
//
// Pattern matches packages/shared/src/__tests__/pilotE2E.test.ts: real Postgres
// via DATABASE_URL, beforeAll seeds the dependency tree, afterAll drops the org
// (Cascade rules clean up everything beneath it). All seed names are tagged with
// a per-run RUN_ID so concurrent test runs against the same DB don't collide.

import { PrismaClient } from "@prisma/client";

export const RUN_ID = `int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export interface SeededOrg {
  orgId: string;
  repoId: string;
  /** Confluence connection orgId (== orgId). Helper exposed for symmetry. */
  connectionOrgId: string;
}

export async function seedOrgWithConfluence(
  prisma: PrismaClient,
  opts: { tag: string },
): Promise<SeededOrg> {
  const tag = `${RUN_ID}-${opts.tag}`;
  const org = await prisma.organization.create({
    data: { name: `org-${tag}`, createdByClerkUserId: `user-${tag}` },
  });
  const repo = await prisma.repository.create({
    data: {
      orgId: org.id,
      githubRepoId: BigInt(Math.floor(Math.random() * 2 ** 31)),
      name: `payments-${tag}`,
      fullName: `acme/payments-${tag}`,
    },
  });
  // Token fields are mocked at the client layer; values here only need to
  // satisfy the schema's NOT NULL constraints.
  await prisma.confluenceConnection.create({
    data: {
      orgId: org.id,
      cloudId: `cloud-${tag}`,
      siteUrl: `https://${tag}.atlassian.net`,
      accessToken: "stub:stub:stub",
      refreshToken: "stub:stub:stub",
      tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopes: ["read:confluence-content.all"],
      // ATL-058 — syncStage and the rest of the chain-state columns
      // were dropped from ConfluenceConnection; refresh-chain state
      // now lives in `sync_jobs`.
    },
  });
  return { orgId: org.id, repoId: repo.id, connectionOrgId: org.id };
}

export async function teardownOrg(prisma: PrismaClient, orgId: string): Promise<void> {
  // Cascade rules on Organization fan out to every dependent table.
  await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
}
