// ATL-016 — Smoke-test every job-payload schema.
//
// One representative valid case + one drift case per schema. The drift case
// is intentionally minimal (missing required field or wrong type on a
// load-bearing one) — full per-field coverage isn't the goal; loud-failure
// proof is.

import { describe, it, expect } from "vitest";
import {
  IngestReposPayloadSchema,
  IngestConfluencePayloadSchema,
  ExtractDependenciesPayloadSchema,
  BuildArchitecturePayloadSchema,
  LinkDocsToCodePayloadSchema,
  ComputeFreshnessPayloadSchema,
  GenerateDocUpdateDraftPayloadSchema,
  WriteProposalDraftToConfluencePayloadSchema,
  ProcessPushEventPayloadSchema,
  ProcessPRWebhookPayloadSchema,
  ProcessConfluencePageEventPayloadSchema,
  ClassifyChangePayloadSchema,
  ExtractSpecDiffPayloadSchema,
  ExtractDocInRepoDiffPayloadSchema,
  SendSlackAlertPayloadSchema,
  GenerateDocsPayloadSchema,
} from "../../schemas/jobs/index.js";

describe("Job payload schemas (ATL-016)", () => {
  describe("IngestReposPayloadSchema", () => {
    it("accepts a minimal valid payload", () => {
      expect(() =>
        IngestReposPayloadSchema.parse({ orgId: "org_1", installationId: 123 }),
      ).not.toThrow();
    });
    it("rejects missing orgId", () => {
      expect(() => IngestReposPayloadSchema.parse({ installationId: 123 })).toThrow();
    });
  });

  describe("IngestConfluencePayloadSchema", () => {
    it("accepts a minimal valid payload", () => {
      expect(() => IngestConfluencePayloadSchema.parse({ orgId: "org_1" })).not.toThrow();
    });
    it("rejects empty orgId", () => {
      expect(() => IngestConfluencePayloadSchema.parse({ orgId: "" })).toThrow();
    });
  });

  describe("ExtractDependenciesPayloadSchema", () => {
    it("accepts a valid payload", () => {
      expect(() => ExtractDependenciesPayloadSchema.parse({ orgId: "org_1" })).not.toThrow();
    });
    it("rejects wrong orgId type", () => {
      expect(() => ExtractDependenciesPayloadSchema.parse({ orgId: 123 })).toThrow();
    });
  });

  describe("BuildArchitecturePayloadSchema", () => {
    it("accepts a valid payload", () => {
      expect(() => BuildArchitecturePayloadSchema.parse({ orgId: "org_1" })).not.toThrow();
    });
    it("rejects missing orgId", () => {
      expect(() => BuildArchitecturePayloadSchema.parse({})).toThrow();
    });
  });

  describe("LinkDocsToCodePayloadSchema", () => {
    it("accepts a valid payload with optional pageIds + advanceSyncStage", () => {
      expect(() =>
        LinkDocsToCodePayloadSchema.parse({
          orgId: "org_1",
          pageIds: ["p1", "p2"],
          advanceSyncStage: true,
        }),
      ).not.toThrow();
    });
    it("rejects pageIds with non-string element", () => {
      expect(() => LinkDocsToCodePayloadSchema.parse({ orgId: "org_1", pageIds: [1] })).toThrow();
    });
  });

  describe("ComputeFreshnessPayloadSchema", () => {
    it("accepts both shape variants (chain-hop + targeted)", () => {
      expect(() => ComputeFreshnessPayloadSchema.parse({ orgId: "org_1" })).not.toThrow();
      expect(() =>
        ComputeFreshnessPayloadSchema.parse({ orgId: "org_1", pageIds: ["p1"] }),
      ).not.toThrow();
    });
    it("rejects advanceSyncStage as a non-boolean", () => {
      expect(() =>
        ComputeFreshnessPayloadSchema.parse({ orgId: "org_1", advanceSyncStage: "true" }),
      ).toThrow();
    });
  });

  describe("GenerateDocUpdateDraftPayloadSchema", () => {
    it("accepts valid", () => {
      expect(() =>
        GenerateDocUpdateDraftPayloadSchema.parse({ orgId: "org_1", proposalId: "p1" }),
      ).not.toThrow();
    });
    it("rejects missing proposalId", () => {
      expect(() => GenerateDocUpdateDraftPayloadSchema.parse({ orgId: "org_1" })).toThrow();
    });
  });

  describe("WriteProposalDraftToConfluencePayloadSchema", () => {
    it("accepts valid", () => {
      expect(() =>
        WriteProposalDraftToConfluencePayloadSchema.parse({
          orgId: "org_1",
          proposalId: "p1",
        }),
      ).not.toThrow();
    });
    it("rejects empty orgId", () => {
      expect(() =>
        WriteProposalDraftToConfluencePayloadSchema.parse({ orgId: "", proposalId: "p1" }),
      ).toThrow();
    });
  });

  describe("ProcessPushEventPayloadSchema", () => {
    it("accepts a valid push event with one commit", () => {
      expect(() =>
        ProcessPushEventPayloadSchema.parse({
          orgId: "org_1",
          repoId: "r1",
          ref: "refs/heads/main",
          beforeSha: null,
          afterSha: "abc",
          commits: [
            {
              sha: "abc",
              parentSha: null,
              authorLogin: null,
              authorName: null,
              authoredAt: "2026-06-08T00:00:00Z",
              commitKind: "feat",
              commitHeadline: null,
              addedPaths: ["a"],
              removedPaths: [],
              modifiedPaths: [],
            },
          ],
        }),
      ).not.toThrow();
    });
    it("rejects when commits is not an array", () => {
      expect(() =>
        ProcessPushEventPayloadSchema.parse({
          orgId: "org_1",
          repoId: "r1",
          ref: "refs/heads/main",
          beforeSha: null,
          afterSha: "abc",
          commits: "not-an-array",
        }),
      ).toThrow();
    });
  });

  describe("ProcessPRWebhookPayloadSchema", () => {
    it("accepts a valid PR webhook payload", () => {
      expect(() =>
        ProcessPRWebhookPayloadSchema.parse({
          orgId: "org_1",
          repoId: "r1",
          prNumber: 42,
          prTitle: "fix",
          prAuthor: "alice",
          mergedAt: "2026-06-08T00:00:00Z",
          changedFiles: [],
        }),
      ).not.toThrow();
    });
    it("rejects when prNumber is missing", () => {
      expect(() =>
        ProcessPRWebhookPayloadSchema.parse({
          orgId: "org_1",
          repoId: "r1",
          prTitle: "fix",
          prAuthor: "alice",
          mergedAt: "2026-06-08T00:00:00Z",
          changedFiles: [],
        }),
      ).toThrow();
    });
  });

  describe("ProcessConfluencePageEventPayloadSchema", () => {
    it("accepts a valid page_updated payload", () => {
      expect(() =>
        ProcessConfluencePageEventPayloadSchema.parse({
          orgId: "org_1",
          confluencePageId: "p1",
          eventType: "page_updated",
          occurredAt: 1735689600000,
        }),
      ).not.toThrow();
    });
    it("rejects an unknown eventType", () => {
      expect(() =>
        ProcessConfluencePageEventPayloadSchema.parse({
          orgId: "org_1",
          confluencePageId: "p1",
          eventType: "page_made_up",
          occurredAt: 1735689600000,
        }),
      ).toThrow();
    });
  });

  describe("ClassifyChangePayloadSchema", () => {
    it("accepts a valid payload", () => {
      expect(() =>
        ClassifyChangePayloadSchema.parse({
          orgId: "org_1",
          eventId: "ev1",
          paths: [{ path: "a.ts", changeKind: "added" }],
        }),
      ).not.toThrow();
    });
    it("rejects unknown changeKind", () => {
      expect(() =>
        ClassifyChangePayloadSchema.parse({
          orgId: "org_1",
          eventId: "ev1",
          paths: [{ path: "a.ts", changeKind: "made_up" }],
        }),
      ).toThrow();
    });
  });

  describe("ExtractSpecDiffPayloadSchema", () => {
    it("accepts valid", () => {
      expect(() =>
        ExtractSpecDiffPayloadSchema.parse({
          orgId: "org_1",
          repoId: "r1",
          eventId: "ev1",
          specPath: "openapi.yaml",
          beforeSha: null,
          afterSha: "abc",
        }),
      ).not.toThrow();
    });
    it("rejects beforeSha as boolean", () => {
      expect(() =>
        ExtractSpecDiffPayloadSchema.parse({
          orgId: "org_1",
          repoId: "r1",
          eventId: "ev1",
          specPath: "openapi.yaml",
          beforeSha: true,
          afterSha: "abc",
        }),
      ).toThrow();
    });
  });

  describe("ExtractDocInRepoDiffPayloadSchema", () => {
    it("accepts valid", () => {
      expect(() =>
        ExtractDocInRepoDiffPayloadSchema.parse({
          orgId: "org_1",
          repoId: "r1",
          eventId: "ev1",
          filePath: "README.md",
          beforeSha: null,
          afterSha: "abc",
          changeKind: "added",
        }),
      ).not.toThrow();
    });
    it("rejects missing changeKind", () => {
      expect(() =>
        ExtractDocInRepoDiffPayloadSchema.parse({
          orgId: "org_1",
          repoId: "r1",
          eventId: "ev1",
          filePath: "README.md",
          beforeSha: null,
          afterSha: "abc",
        }),
      ).toThrow();
    });
  });

  describe("SendSlackAlertPayloadSchema", () => {
    it("accepts valid", () => {
      expect(() =>
        SendSlackAlertPayloadSchema.parse({
          orgId: "org_1",
          pageId: "p1",
          previousScore: "fresh",
          newScore: "stale",
          prNumber: 0,
          prTitle: "Nightly sync",
        }),
      ).not.toThrow();
    });
    it("rejects prNumber as a string", () => {
      expect(() =>
        SendSlackAlertPayloadSchema.parse({
          orgId: "org_1",
          pageId: "p1",
          previousScore: "fresh",
          newScore: "stale",
          prNumber: "0",
          prTitle: "Nightly sync",
        }),
      ).toThrow();
    });
  });

  describe("GenerateDocsPayloadSchema", () => {
    it("accepts a minimal valid payload", () => {
      expect(() =>
        GenerateDocsPayloadSchema.parse({ orgId: "org_1", spaceId: "sp_1" }),
      ).not.toThrow();
    });
    it("rejects missing spaceId", () => {
      expect(() => GenerateDocsPayloadSchema.parse({ orgId: "org_1" })).toThrow();
    });
  });
});
