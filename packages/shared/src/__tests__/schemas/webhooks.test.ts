// ATL-016 — Smoke-test webhook body schemas.

import { describe, it, expect } from "vitest";
import {
  GitHubInstallationPayloadSchema,
  GitHubInstallationRepositoriesPayloadSchema,
  GitHubPullRequestPayloadSchema,
  GitHubPushPayloadSchema,
  ConfluenceWebhookBodySchema,
} from "../../schemas/webhooks/index.js";

describe("Webhook body schemas (ATL-016)", () => {
  describe("GitHubInstallationPayloadSchema", () => {
    it("accepts minimal valid payload", () => {
      expect(() =>
        GitHubInstallationPayloadSchema.parse({ action: "deleted", installation: { id: 123 } }),
      ).not.toThrow();
    });
    it("rejects missing installation.id", () => {
      expect(() =>
        GitHubInstallationPayloadSchema.parse({ action: "deleted", installation: {} }),
      ).toThrow();
    });
  });

  describe("GitHubInstallationRepositoriesPayloadSchema", () => {
    it("accepts payload with default empty arrays", () => {
      const r = GitHubInstallationRepositoriesPayloadSchema.parse({
        action: "added",
        installation: { id: 123 },
      });
      expect(r.repositories_added).toEqual([]);
      expect(r.repositories_removed).toEqual([]);
    });
    it("rejects when installation is missing", () => {
      expect(() =>
        GitHubInstallationRepositoriesPayloadSchema.parse({ action: "added" }),
      ).toThrow();
    });
  });

  describe("GitHubPullRequestPayloadSchema", () => {
    it("accepts a closed-merged PR payload", () => {
      expect(() =>
        GitHubPullRequestPayloadSchema.parse({
          action: "closed",
          number: 42,
          pull_request: {
            title: "fix",
            user: { login: "alice" },
            merged: true,
            merged_at: "2026-06-08T00:00:00Z",
          },
          repository: { id: 1, name: "r", full_name: "o/r" },
        }),
      ).not.toThrow();
    });
    it("rejects when merged is missing", () => {
      expect(() =>
        GitHubPullRequestPayloadSchema.parse({
          action: "closed",
          number: 42,
          pull_request: { title: "fix", user: { login: "alice" } },
          repository: { id: 1, name: "r", full_name: "o/r" },
        }),
      ).toThrow();
    });
  });

  describe("GitHubPushPayloadSchema", () => {
    it("accepts a minimal push payload", () => {
      expect(() =>
        GitHubPushPayloadSchema.parse({
          ref: "refs/heads/main",
          before: "abc",
          after: "def",
          commits: [],
          head_commit: null,
          repository: { id: 1, name: "r", full_name: "o/r" },
        }),
      ).not.toThrow();
    });
    it("rejects missing repository.id", () => {
      expect(() =>
        GitHubPushPayloadSchema.parse({
          ref: "refs/heads/main",
          before: "abc",
          after: "def",
          commits: [],
          head_commit: null,
          repository: { name: "r", full_name: "o/r" },
        }),
      ).toThrow();
    });
  });

  describe("ConfluenceWebhookBodySchema", () => {
    it("accepts a minimal page_updated body", () => {
      expect(() =>
        ConfluenceWebhookBodySchema.parse({
          event: "page_updated",
          page: { id: "12345" },
          timestamp: 1735689600000,
        }),
      ).not.toThrow();
    });
    it("rejects when event is missing", () => {
      expect(() => ConfluenceWebhookBodySchema.parse({ page: { id: "1" } })).toThrow();
    });
  });
});
