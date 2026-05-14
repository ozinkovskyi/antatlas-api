import { describe, it, expect, vi } from "vitest";

// Mock bullmq before importing queue.service — instantiating Queue at
// module load otherwise tries to dial Redis.
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: vi.fn(), close: vi.fn() })),
}));
vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import {
  validateIngestReposPayload,
  InvalidJobPayloadError,
} from "../../services/queue.service.js";

// 2026-05-14 — #83 BullMQ corrupt payload investigation outcome.
// No source for `<uuid>\nINSERT 0 1` was found in the codebase
// (investigation in docs/backlog/bullmq-corrupt-payload-source.md
// concluded the source was external manual ops). This validator is the
// defensive floor against any FUTURE programming bug that could produce
// similar corruption — e.g. accidentally reading `.command` from a pg
// QueryResult instead of `.rows[0].id`.
//
// The guard targets the specific corruption SIGNATURE (newline followed
// by `INSERT|UPDATE|DELETE|SELECT|COPY|MERGE <digits>`) rather than
// enforcing strict UUID shape on every field. Trade-off documented in
// queue.service.ts.

const VALID_UUID = "32a1d3f1-e683-40d7-8605-93ff3f0d3c20";
const VALID_UUID_2 = "a3b95883-01c1-419b-b6a4-47188dc10968";

describe("validateIngestReposPayload — happy paths", () => {
  it("accepts the minimum-required shape (orgId + installationId)", () => {
    expect(() => validateIngestReposPayload({
      orgId: VALID_UUID,
      installationId: 128_708_832,
    })).not.toThrow();
  });

  it("accepts the full shape with all optional fields", () => {
    expect(() => validateIngestReposPayload({
      orgId: VALID_UUID,
      installationId: 12345,
      repoIds: [VALID_UUID_2],
      syncJobId: VALID_UUID,
      githubRepoIds: ["555", "12345"],
    })).not.toThrow();
  });

  // The guard targets a specific corruption pattern, NOT strict UUID
  // shape. Test fixtures elsewhere use "org-1" etc.; the validator
  // must accept these so existing routes keep working.
  it("accepts non-UUID orgId values (no strict UUID enforcement)", () => {
    expect(() => validateIngestReposPayload({
      orgId: "org-1",
      installationId: 1,
    })).not.toThrow();
    expect(() => validateIngestReposPayload({
      orgId: "anything-clean",
      installationId: 1,
      syncJobId: "sync-job-id-123",
    })).not.toThrow();
  });

  it("accepts installationId as bigint or number", () => {
    expect(() => validateIngestReposPayload({
      orgId: VALID_UUID,
      installationId: 1n,
    })).not.toThrow();
    expect(() => validateIngestReposPayload({
      orgId: VALID_UUID,
      installationId: 1,
    })).not.toThrow();
  });
});

describe("validateIngestReposPayload — corruption guards", () => {
  // THE incident we're guarding against: real corrupt payload from
  // bull:github-ingestion:202 on 2026-05-13.
  it("rejects the historical bug pattern: UUID with trailing '\\nINSERT 0 1' in syncJobId", () => {
    const corrupt = `${VALID_UUID_2}\nINSERT 0 1`;
    expect(() => validateIngestReposPayload({
      orgId: VALID_UUID,
      installationId: 1,
      syncJobId: corrupt,
    })).toThrow(InvalidJobPayloadError);
  });

  it("InvalidJobPayloadError surfaces the problematic field name", () => {
    try {
      validateIngestReposPayload({
        orgId: VALID_UUID,
        installationId: 1,
        syncJobId: "<uuid>\nINSERT 0 1",
      });
      throw new Error("expected validator to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidJobPayloadError);
      expect((err as InvalidJobPayloadError).field).toBe("syncJobId");
      expect((err as InvalidJobPayloadError).value).toBe("<uuid>\nINSERT 0 1");
    }
  });

  it("rejects corrupt orgId (psql INSERT output spliced in)", () => {
    expect(() => validateIngestReposPayload({
      orgId: `${VALID_UUID}\nINSERT 0 1`,
      installationId: 1,
    })).toThrow(/orgId/);
  });

  it("rejects corrupt repoIds entry (per-element scan)", () => {
    expect(() => validateIngestReposPayload({
      orgId: VALID_UUID,
      installationId: 1,
      repoIds: [VALID_UUID, `${VALID_UUID_2}\nINSERT 0 1`],
    })).toThrow(/repoIds\[\]/);
  });

  it("rejects corrupt githubRepoIds entry (per-element scan)", () => {
    expect(() => validateIngestReposPayload({
      orgId: VALID_UUID,
      installationId: 1,
      githubRepoIds: ["555", "12345\nUPDATE 1"],
    })).toThrow(/githubRepoIds\[\]/);
  });

  it("catches the broader pattern: any pg command (UPDATE / DELETE / SELECT / COPY / MERGE)", () => {
    const verbs = ["UPDATE 1", "DELETE 3", "SELECT 12", "COPY 100", "MERGE 7"];
    for (const v of verbs) {
      expect(() => validateIngestReposPayload({
        orgId: VALID_UUID,
        installationId: 1,
        syncJobId: `clean-prefix\n${v}`,
      })).toThrow(InvalidJobPayloadError);
    }
  });

  it("does NOT misfire on legitimate strings that happen to contain INSERT/UPDATE etc. words", () => {
    // A doc title or path could contain the substring "INSERT" without
    // being psql output. The pattern requires `\n<verb> <digits>` —
    // a single line containing the word in prose stays clean.
    expect(() => validateIngestReposPayload({
      orgId: "team-named-insert-warriors",
      installationId: 1,
      syncJobId: "INSERT word in middle without newline or digits",
    })).not.toThrow();
  });

  it("does NOT misfire on a string with a newline but no SQL verb after it", () => {
    // A multi-line free-text field with a normal continuation must pass.
    expect(() => validateIngestReposPayload({
      orgId: "clean\nfield",
      installationId: 1,
    })).not.toThrow();
  });

  it("does NOT scan non-string fields (installationId number stays untouched)", () => {
    // Numbers can't carry the corruption pattern; sanity-check that the
    // typeof guard prevents a TypeError on .test() with non-strings.
    expect(() => validateIngestReposPayload({
      orgId: VALID_UUID,
      installationId: 999,
    })).not.toThrow();
  });

  it("accepts missing optional fields (validator only fires when present)", () => {
    // repoIds and syncJobId both optional; absence must NOT throw.
    expect(() => validateIngestReposPayload({
      orgId: VALID_UUID,
      installationId: 1,
    })).not.toThrow();
    expect(() => validateIngestReposPayload({
      orgId: VALID_UUID,
      installationId: 1,
      repoIds: [],
    })).not.toThrow();
  });

  it("error message is bounded (large values don't blow up logs)", () => {
    // Pin that the error message slices the value at 80 chars. A
    // pathological payload shouldn't produce a 100MB log line.
    const huge = "x".repeat(10_000) + "\nINSERT 0 1";
    try {
      validateIngestReposPayload({
        orgId: VALID_UUID,
        installationId: 1,
        syncJobId: huge,
      });
      throw new Error("expected validator to throw");
    } catch (err) {
      if (err instanceof InvalidJobPayloadError) {
        expect(err.message.length).toBeLessThan(200);
      } else {
        throw err;
      }
    }
  });
});
