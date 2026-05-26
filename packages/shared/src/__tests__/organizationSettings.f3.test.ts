import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";

// F3 (A1) — OrganizationSettings consent + token-budget defaults.
//
// These defaults are LOAD-BEARING for the trust gate. B1 (the drafter) reads
// `docBodyToLLM` to decide whether to transmit the page body to Claude.
// If the default ever flipped to `true` accidentally, every existing org
// would silently start transmitting bodies on their next stale transition
// — a brand-promise regression.
//
// Mirror: memory/project_impact_feature_system_design.md §2 (trust-gate matrix).

const prisma = new PrismaClient();
const RUN_ID = `orgcfg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId: string;

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `org-${RUN_ID}`, createdByClerkUserId: `user-test-` + RUN_ID },
  });
  orgId = org.id;
});

afterAll(async () => {
  if (orgId) await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
  await prisma.$disconnect();
});

describe("OrganizationSettings — F3 consent + budget (A1)", () => {
  it("docBodyToLLM defaults to FALSE when settings row is created without the field", async () => {
    // The default is the trust gate. The drafter's abstain path reads this
    // column; if the default ever flipped to true, every existing org would
    // silently start transmitting page bodies to Claude on next stale tick.
    const row = await prisma.organizationSettings.create({
      data: { orgId },
    });
    try {
      expect(row.docBodyToLLM).toBe(false);
    } finally {
      await prisma.organizationSettings.delete({ where: { id: row.id } });
    }
  });

  it("drafterTokenBudgetPerHour defaults to 10000", async () => {
    const row = await prisma.organizationSettings.create({
      data: { orgId },
    });
    try {
      expect(row.drafterTokenBudgetPerHour).toBe(10000);
    } finally {
      await prisma.organizationSettings.delete({ where: { id: row.id } });
    }
  });

  it("docBodyToLLM round-trips when explicitly set true (consent given)", async () => {
    const row = await prisma.organizationSettings.create({
      data: { orgId, docBodyToLLM: true },
    });
    try {
      expect(row.docBodyToLLM).toBe(true);
      // And the inverse update path
      const updated = await prisma.organizationSettings.update({
        where: { id: row.id },
        data: { docBodyToLLM: false },
      });
      expect(updated.docBodyToLLM).toBe(false);
    } finally {
      await prisma.organizationSettings.delete({ where: { id: row.id } });
    }
  });

  it("drafterTokenBudgetPerHour accepts custom integer overrides", async () => {
    const row = await prisma.organizationSettings.create({
      data: { orgId, drafterTokenBudgetPerHour: 50000 },
    });
    try {
      expect(row.drafterTokenBudgetPerHour).toBe(50000);
    } finally {
      await prisma.organizationSettings.delete({ where: { id: row.id } });
    }
  });

  it("docBodyToLLM is independent of noLLMMode — they govern DIFFERENT data classes", async () => {
    // System-design §2 invariant: docBodyToLLM is NOT folded into noLLMMode.
    // This test pins the orthogonality by writing each combination and
    // reading both back independently.
    const row = await prisma.organizationSettings.create({
      data: { orgId, noLLMMode: true, docBodyToLLM: false },
    });
    try {
      expect(row.noLLMMode).toBe(true);
      expect(row.docBodyToLLM).toBe(false);

      const flipped = await prisma.organizationSettings.update({
        where: { id: row.id },
        data: { noLLMMode: false, docBodyToLLM: true },
      });
      expect(flipped.noLLMMode).toBe(false);
      expect(flipped.docBodyToLLM).toBe(true);
    } finally {
      await prisma.organizationSettings.delete({ where: { id: row.id } });
    }
  });
});
