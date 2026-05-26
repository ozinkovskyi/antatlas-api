import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const RUN_ID = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId: string;
let docSourceId: string;
let repoId: string;
let otherRepoId: string;
let serviceId: string;
let specId: string;

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `dcm-${RUN_ID}`, createdByClerkUserId: `user-test-` + RUN_ID },
  });
  orgId = org.id;

  const repo = await prisma.repository.create({
    data: { orgId, githubRepoId: BigInt(Date.now()), name: `repo-a-${RUN_ID}`, fullName: `org/repo-a-${RUN_ID}` },
  });
  repoId = repo.id;

  const other = await prisma.repository.create({
    data: { orgId, githubRepoId: BigInt(Date.now() + 1), name: `repo-b-${RUN_ID}`, fullName: `org/repo-b-${RUN_ID}` },
  });
  otherRepoId = other.id;

  const service = await prisma.serviceNode.create({
    data: { orgId, name: `svc-${RUN_ID}`, repoId },
  });
  serviceId = service.id;

  const spec = await prisma.spec.create({
    data: { orgId, source: "github", externalId: `openapi-${RUN_ID}.yaml`, title: "test spec" },
  });
  specId = spec.id;
});

// Each test gets a fresh DocSource: the @@unique([orgId, docSourceId]) constraint
// (T5) means at most one match per doc, so tests can no longer share a doc.
beforeEach(async () => {
  const ds = await prisma.docSource.create({
    data: {
      orgId,
      provider: "confluence",
      externalId: `ext-${RUN_ID}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title: "Test Doc",
    },
  });
  docSourceId = ds.id;
});

afterAll(async () => {
  if (orgId) {
    await prisma.organization.delete({ where: { id: orgId } });
  }
  await prisma.$disconnect();
});

describe("DocCodeMatch — model-level", () => {
  it("creates a match with system defaults: status=unmapped, decidedBy=system, decidedAt set, docType=unmapped", async () => {
    const match = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId },
    });

    expect(match.status).toBe("unmapped");
    expect(match.docType).toBe("unmapped");
    expect(match.decidedBy).toBe("system");
    expect(match.decidedAt).toBeInstanceOf(Date);
    expect(match.repoId).toBeNull();
    expect(match.specId).toBeNull();
    expect(match.serviceId).toBeNull();
    expect(match.score).toBeNull();
    expect(match.decidedByUserId).toBeNull();
  });

  it("creates an auto_linked match with all FKs and a score", async () => {
    const match = await prisma.docCodeMatch.create({
      data: {
        orgId,
        docSourceId,
        repoId,
        serviceId,
        specId,
        docType: "service",
        status: "auto_linked",
        score: 0.87,
      },
    });

    expect(match.status).toBe("auto_linked");
    expect(match.docType).toBe("service");
    expect(match.repoId).toBe(repoId);
    expect(match.serviceId).toBe(serviceId);
    expect(match.specId).toBe(specId);
    expect(match.score).toBe(0.87);
    expect(match.decidedBy).toBe("system");
  });

  it("updates a match: status auto_linked → needs_review with decidedBy=human + decidedByUserId", async () => {
    const created = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId, repoId, status: "auto_linked", score: 0.4 },
    });

    const updated = await prisma.docCodeMatch.update({
      where: { id: created.id },
      data: {
        status: "needs_review",
        decidedBy: "human",
        decidedByUserId: "clerk-user-42",
        decidedAt: new Date("2026-04-27T10:00:00.000Z"),
      },
    });

    expect(updated.status).toBe("needs_review");
    expect(updated.decidedBy).toBe("human");
    expect(updated.decidedByUserId).toBe("clerk-user-42");
    expect(updated.decidedAt.toISOString()).toBe("2026-04-27T10:00:00.000Z");
    expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());
  });

  it("supports unmapped docs: no repo/service/spec, status=unmapped, no score required", async () => {
    const match = await prisma.docCodeMatch.create({
      data: {
        orgId,
        docSourceId,
        docType: "unmapped",
        status: "unmapped",
      },
    });

    expect(match.repoId).toBeNull();
    expect(match.serviceId).toBeNull();
    expect(match.specId).toBeNull();
    expect(match.status).toBe("unmapped");
    expect(match.docType).toBe("unmapped");
    expect(match.score).toBeNull();
  });

  it("rejects a second match for the same (orgId, docSourceId): one match per doc (T5 unique constraint)", async () => {
    await prisma.docCodeMatch.create({
      data: { orgId, docSourceId, repoId, status: "auto_linked", docType: "overview", score: 0.7 },
    });

    await expect(
      prisma.docCodeMatch.create({
        data: { orgId, docSourceId, repoId: otherRepoId, status: "auto_linked", docType: "overview", score: 0.6 },
      }),
    ).rejects.toThrow(/Unique constraint failed/);
  });

  it("score is decoupled from status: high score can be needs_review and low/null score can be auto_linked", async () => {
    const a = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId, repoId, status: "needs_review", score: 0.99 },
    });

    // Second match needs its own DocSource per the @@unique([orgId, docSourceId]) constraint.
    const ds2 = await prisma.docSource.create({
      data: {
        orgId,
        provider: "confluence",
        externalId: `ext-${RUN_ID}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        title: "Test Doc 2",
      },
    });
    const b = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId: ds2.id, repoId: otherRepoId, status: "auto_linked", score: null },
    });

    expect(a.score).toBe(0.99);
    expect(a.status).toBe("needs_review");
    expect(b.score).toBeNull();
    expect(b.status).toBe("auto_linked");
  });

  it("nulls repoId on cascade SetNull when the linked Repository is deleted", async () => {
    const tempRepo = await prisma.repository.create({
      data: { orgId, githubRepoId: BigInt(Date.now() + 9999), name: `tmp-${RUN_ID}`, fullName: `org/tmp-${RUN_ID}` },
    });
    const match = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId, repoId: tempRepo.id, status: "auto_linked" },
    });

    await prisma.repository.delete({ where: { id: tempRepo.id } });

    const after = await prisma.docCodeMatch.findUnique({ where: { id: match.id } });
    expect(after).not.toBeNull();
    expect(after!.repoId).toBeNull();
    expect(after!.status).toBe("auto_linked");
  });

  it("cascades match deletion when the parent DocSource is deleted", async () => {
    const ds = await prisma.docSource.create({
      data: { orgId, provider: "notion", externalId: `cascade-${RUN_ID}`, title: "Cascade test" },
    });
    const match = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId: ds.id, status: "auto_linked" },
    });

    await prisma.docSource.delete({ where: { id: ds.id } });

    const after = await prisma.docCodeMatch.findUnique({ where: { id: match.id } });
    expect(after).toBeNull();
  });
});
