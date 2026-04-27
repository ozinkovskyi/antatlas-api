import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient, type SignalType } from "@prisma/client";
import { canAutoLink, isWeakEvidence, WEAK_EVIDENCE_SIGNAL_TYPES } from "../utils/matchSignals.js";

const prisma = new PrismaClient();
const RUN_ID = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let orgId: string;
let docSourceId: string;
let repoId: string;
let otherRepoId: string;
let matchId: string;

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `sig-${RUN_ID}`, createdByClerkUserId: "user-test" },
  });
  orgId = org.id;

  const docSource = await prisma.docSource.create({
    data: { orgId, provider: "confluence", externalId: `ext-${RUN_ID}`, title: "Doc" },
  });
  docSourceId = docSource.id;

  repoId = (
    await prisma.repository.create({
      data: { orgId, githubRepoId: BigInt(Date.now()), name: `r1-${RUN_ID}`, fullName: `o/r1-${RUN_ID}` },
    })
  ).id;
  otherRepoId = (
    await prisma.repository.create({
      data: { orgId, githubRepoId: BigInt(Date.now() + 1), name: `r2-${RUN_ID}`, fullName: `o/r2-${RUN_ID}` },
    })
  ).id;

  matchId = (
    await prisma.docCodeMatch.create({
      data: { orgId, docSourceId, repoId, status: "auto_linked", docType: "service" },
    })
  ).id;
});

afterAll(async () => {
  if (orgId) await prisma.organization.delete({ where: { id: orgId } });
  await prisma.$disconnect();
});

describe("MatchSignal — model & explainability", () => {
  it("creates a signal with all required fields", async () => {
    const signal = await prisma.matchSignal.create({
      data: {
        orgId,
        matchId,
        type: "file_path",
        source: "regex",
        value: "packages/api/src/routes/freshness.ts",
        weight: 0.9,
        evidenceText: "see `packages/api/src/routes/freshness.ts` for the handler",
        evidenceLocation: "page-id-123:offset 1450-1497",
      },
    });

    expect(signal.id).toBeTruthy();
    expect(signal.type).toBe("file_path");
    expect(signal.source).toBe("regex");
    expect(signal.value).toBe("packages/api/src/routes/freshness.ts");
    expect(signal.weight).toBe(0.9);
    expect(signal.evidenceText).toContain("freshness.ts");
    expect(signal.evidenceLocation).toBe("page-id-123:offset 1450-1497");
    expect(signal.createdAt).toBeInstanceOf(Date);
  });

  it("supports many signals attached to one match", async () => {
    const m = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId, repoId, status: "auto_linked", docType: "service" },
    });

    await prisma.matchSignal.createMany({
      data: [
        { orgId, matchId: m.id, type: "repo_url", source: "regex", value: "github.com/o/r1", weight: 1.0 },
        { orgId, matchId: m.id, type: "repo_name", source: "regex", value: "r1", weight: 0.9 },
        { orgId, matchId: m.id, type: "file_path", source: "regex", value: "src/index.ts", weight: 0.8 },
        { orgId, matchId: m.id, type: "codeowners", source: "github_api", value: "@platform-team", weight: 0.7 },
      ],
    });

    const signals = await prisma.matchSignal.findMany({ where: { matchId: m.id } });
    expect(signals).toHaveLength(4);
    const types = new Set(signals.map((s) => s.type));
    expect(types).toEqual(new Set(["repo_url", "repo_name", "file_path", "codeowners"]));
  });

  it("supports multiple evidence records pointing to the same repo (one match, many signals)", async () => {
    const m = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId, repoId, status: "auto_linked", docType: "overview" },
    });

    await prisma.matchSignal.createMany({
      data: [
        {
          orgId,
          matchId: m.id,
          type: "repo_url",
          source: "regex",
          value: "https://github.com/o/r1",
          weight: 1.0,
          evidenceText: "...spec lives in https://github.com/o/r1...",
          evidenceLocation: "section: Architecture",
        },
        {
          orgId,
          matchId: m.id,
          type: "file_path",
          source: "regex",
          value: "src/freshness.ts",
          weight: 0.9,
          evidenceText: "implementation: src/freshness.ts",
          evidenceLocation: "section: Implementation",
        },
        {
          orgId,
          matchId: m.id,
          type: "package_name",
          source: "ast",
          value: "@antatlas/worker",
          weight: 0.85,
          evidenceText: "imported from @antatlas/worker",
          evidenceLocation: "section: Implementation",
        },
      ],
    });

    const signals = await prisma.matchSignal.findMany({ where: { matchId: m.id } });
    expect(signals).toHaveLength(3);
    expect(signals.every((s) => s.evidenceText && s.evidenceLocation)).toBe(true);
  });

  it("signal data can explain a match: each signal carries human-readable evidence", async () => {
    const m = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId, repoId, status: "auto_linked", docType: "runbook" },
    });
    await prisma.matchSignal.createMany({
      data: [
        {
          orgId,
          matchId: m.id,
          type: "repo_name",
          source: "regex",
          value: "r1",
          weight: 0.9,
          evidenceText: 'page title says "r1 runbook"',
          evidenceLocation: "title",
        },
        {
          orgId,
          matchId: m.id,
          type: "doc_link",
          source: "regex",
          value: "/wiki/spaces/ENG/pages/123",
          weight: 0.5,
          evidenceText: "linked from Engineering > Onboarding",
          evidenceLocation: "page-id-123:offset 200-260",
        },
      ],
    });

    const explained = await prisma.docCodeMatch.findUnique({
      where: { id: m.id },
      include: { signals: true },
    });

    expect(explained).not.toBeNull();
    expect(explained!.signals).toHaveLength(2);
    const summary = explained!.signals.map((s) => `${s.type}@${s.weight}: ${s.evidenceText}`).join("; ");
    expect(summary).toContain("repo_name@0.9");
    expect(summary).toContain("doc_link@0.5");
    expect(summary).toContain("title");
  });

  it("signals are not lost when a second linking pass appends more signals to the same match", async () => {
    const m = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId, repoId, status: "auto_linked", docType: "rfc" },
    });

    await prisma.matchSignal.createMany({
      data: [
        { orgId, matchId: m.id, type: "repo_url", source: "regex", value: "github.com/o/r1", weight: 1.0 },
        { orgId, matchId: m.id, type: "file_path", source: "regex", value: "src/a.ts", weight: 0.9 },
      ],
    });

    // Second linking pass discovers two more signals — must not wipe the first batch.
    await prisma.matchSignal.createMany({
      data: [
        { orgId, matchId: m.id, type: "package_name", source: "ast", value: "@antatlas/api", weight: 0.85 },
        { orgId, matchId: m.id, type: "codeowners", source: "github_api", value: "@team", weight: 0.7 },
      ],
    });

    const all = await prisma.matchSignal.findMany({ where: { matchId: m.id }, orderBy: { createdAt: "asc" } });
    expect(all).toHaveLength(4);
    const values = all.map((s) => s.value);
    expect(values).toEqual(["github.com/o/r1", "src/a.ts", "@antatlas/api", "@team"]);
  });

  it("signals stay attached to their org and match after a separate orgId match exists in the same DB", async () => {
    // Sanity: cross-org isolation in queries
    const otherOrg = await prisma.organization.create({
      data: { name: `sig-other-${RUN_ID}`, createdByClerkUserId: "user-test" },
    });
    try {
      const otherDS = await prisma.docSource.create({
        data: { orgId: otherOrg.id, provider: "confluence", externalId: `ext-other-${RUN_ID}`, title: "Other" },
      });
      const otherMatch = await prisma.docCodeMatch.create({
        data: { orgId: otherOrg.id, docSourceId: otherDS.id, status: "auto_linked" },
      });
      await prisma.matchSignal.create({
        data: { orgId: otherOrg.id, matchId: otherMatch.id, type: "repo_url", source: "regex", value: "x", weight: 1 },
      });

      const ours = await prisma.matchSignal.findMany({ where: { orgId } });
      expect(ours.every((s) => s.orgId === orgId)).toBe(true);
      const theirs = await prisma.matchSignal.findMany({ where: { orgId: otherOrg.id } });
      expect(theirs).toHaveLength(1);
    } finally {
      await prisma.organization.delete({ where: { id: otherOrg.id } });
    }
  });

  it("supports multi-repo: two matches for one DocSource, each with its own evidence trail", async () => {
    const ds = await prisma.docSource.create({
      data: { orgId, provider: "notion", externalId: `multi-${RUN_ID}`, title: "Cross-repo doc" },
    });
    const mA = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId: ds.id, repoId, status: "auto_linked", docType: "overview" },
    });
    const mB = await prisma.docCodeMatch.create({
      data: { orgId, docSourceId: ds.id, repoId: otherRepoId, status: "auto_linked", docType: "overview" },
    });

    await prisma.matchSignal.createMany({
      data: [
        { orgId, matchId: mA.id, type: "repo_url", source: "regex", value: "github.com/o/r1", weight: 1 },
        { orgId, matchId: mB.id, type: "repo_url", source: "regex", value: "github.com/o/r2", weight: 1 },
      ],
    });

    const sigsA = await prisma.matchSignal.findMany({ where: { matchId: mA.id } });
    const sigsB = await prisma.matchSignal.findMany({ where: { matchId: mB.id } });
    expect(sigsA[0]!.value).toBe("github.com/o/r1");
    expect(sigsB[0]!.value).toBe("github.com/o/r2");
  });
});

describe("canAutoLink predicate — LLM-only evidence is weak", () => {
  it("returns false when there are no signals", () => {
    expect(canAutoLink([])).toBe(false);
  });

  it("returns false when every signal is llm_semantic_support", () => {
    expect(
      canAutoLink([
        { type: "llm_semantic_support" },
        { type: "llm_semantic_support" },
      ]),
    ).toBe(false);
  });

  it("returns true when at least one signal is non-LLM evidence", () => {
    expect(
      canAutoLink([
        { type: "llm_semantic_support" },
        { type: "repo_url" },
      ]),
    ).toBe(true);
  });

  it("returns true for hard evidence (repo_url, file_path, codeowners, etc.)", () => {
    const types: SignalType[] = ["repo_url", "file_path", "codeowners", "manual_override", "spec_endpoint"];
    for (const t of types) {
      expect(canAutoLink([{ type: t }])).toBe(true);
    }
  });

  it("isWeakEvidence flags only llm_semantic_support", () => {
    expect(isWeakEvidence("llm_semantic_support")).toBe(true);
    expect(isWeakEvidence("repo_url")).toBe(false);
    expect(isWeakEvidence("file_path")).toBe(false);
    expect(WEAK_EVIDENCE_SIGNAL_TYPES.size).toBe(1);
  });
});
