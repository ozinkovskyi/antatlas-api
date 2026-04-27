import { describe, it, expect } from "vitest";
import { decide } from "@antatlas/shared";
import {
  collectDeterministicSignals,
  llmLinksToSignals,
  llmLinksToSignalsWithDrops,
} from "../../matching/collectSignals.js";

const REPO_A = {
  id: "r-a",
  name: "user-service",
  fullName: "acme/user-service",
  files: [{ id: "f-1", path: "src/handler.ts" }],
};
const REPO_B = {
  id: "r-b",
  name: "billing-service",
  fullName: "acme/billing-service",
  files: [{ id: "f-2", path: "src/billing.ts" }],
};

describe("collectDeterministicSignals — repo_url regex", () => {
  it("emits a repo_url signal for an explicit GitHub URL", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "Notes",
      pageContent: "see https://github.com/acme/user-service for code",
      spaceKey: "ENG",
      repos: [REPO_A],
    });
    const repoUrl = sigs.find((s) => s.type === "repo_url");
    expect(repoUrl).toBeDefined();
    expect(repoUrl!.repoId).toBe(REPO_A.id);
    expect(repoUrl!.weight).toBe(1.0);
    expect(repoUrl!.evidenceText).toContain("github.com/acme/user-service");
  });
});

describe("collectDeterministicSignals — file_path regex", () => {
  it("emits a file_path signal when content references a real file in a repo", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "Handler",
      pageContent: "see src/handler.ts for the implementation",
      spaceKey: "ENG",
      repos: [REPO_A],
    });
    const fp = sigs.find((s) => s.type === "file_path");
    expect(fp).toBeDefined();
    expect(fp!.repoId).toBe(REPO_A.id);
    expect(fp!.weight).toBe(0.9);
    expect(fp!.value).toBe("src/handler.ts");
  });

  it("does NOT emit a file_path signal when the path doesn't exist in any repo", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "Doc",
      pageContent: "see src/nope.ts for nothing",
      spaceKey: "ENG",
      repos: [REPO_A],
    });
    expect(sigs.find((s) => s.type === "file_path")).toBeUndefined();
  });
});

describe("collectDeterministicSignals — repo_name from title", () => {
  it("matches a repo whose name appears as a title word", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "user-service architecture",
      pageContent: "no code here",
      spaceKey: "ENG",
      repos: [REPO_A],
    });
    const rn = sigs.find((s) => s.type === "repo_name");
    expect(rn).toBeDefined();
    expect(rn!.repoId).toBe(REPO_A.id);
    expect(rn!.weight).toBe(0.6);
    expect(rn!.evidenceLocation).toBe("title");
  });

  it("ignores title words shorter than 3 chars", () => {
    const tinyRepo = { ...REPO_A, name: "ab", id: "r-tiny" };
    const sigs = collectDeterministicSignals({
      pageTitle: "ab",
      pageContent: "",
      spaceKey: "ENG",
      repos: [tinyRepo],
    });
    expect(sigs.find((s) => s.type === "repo_name")).toBeUndefined();
  });
});

describe("collectDeterministicSignals — codeowners regex", () => {
  it("emits a codeowners signal when an @org/team mention matches a repo name", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "Doc",
      pageContent: "owned by @acme/user-service team",
      spaceKey: "ENG",
      repos: [REPO_A],
    });
    const co = sigs.find((s) => s.type === "codeowners");
    expect(co).toBeDefined();
    expect(co!.repoId).toBe(REPO_A.id);
    expect(co!.weight).toBe(0.7);
  });
});

describe("llmLinksToSignals", () => {
  it("only ever emits llm_semantic_support — never repo_url or file_path", () => {
    const sigs = llmLinksToSignals(
      [{ repoName: "user-service", filePaths: ["src/handler.ts"], confidence: 0.9 }],
      [REPO_A],
    );
    expect(sigs).toHaveLength(1);
    expect(sigs[0]!.type).toBe("llm_semantic_support");
    expect(sigs[0]!.repoId).toBe(REPO_A.id);
    // File paths surface as evidence text only — never as a separate file_path signal
    expect(sigs[0]!.evidenceText).toContain("src/handler.ts");
  });

  it("caps LLM confidence at LLM_WEIGHT_CAP (0.7) so raw confidence cannot drive auto-link", () => {
    const sigs = llmLinksToSignals(
      [{ repoName: "user-service", filePaths: [], confidence: 1.0 }],
      [REPO_A],
    );
    expect(sigs[0]!.weight).toBeLessThanOrEqual(0.7);
  });

  it("ignores LLM links targeting unknown repos", () => {
    const sigs = llmLinksToSignals(
      [{ repoName: "unknown-service", filePaths: [], confidence: 0.9 }],
      [REPO_A],
    );
    expect(sigs).toHaveLength(0);
  });

  it("llmLinksToSignalsWithDrops surfaces unknown-repo names for telemetry (P14j)", () => {
    const result = llmLinksToSignalsWithDrops(
      [
        { repoName: "user-service", filePaths: [], confidence: 0.9 },
        { repoName: "ghost-service", filePaths: [], confidence: 0.9 },
        { repoName: "phantom-service", filePaths: [], confidence: 0.9 },
      ],
      [REPO_A],
    );
    expect(result.signals).toHaveLength(1);
    expect(result.signals[0]!.repoId).toBe(REPO_A.id);
    expect(result.droppedRepoNames).toEqual(["ghost-service", "phantom-service"]);
  });
});

describe("integration: collected signals → decide()", () => {
  it("repo_url + file_path → engine returns auto_linked for that repo", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "Handler",
      pageContent: "https://github.com/acme/user-service and src/handler.ts",
      spaceKey: "ENG",
      repos: [REPO_A],
    });
    const d = decide(sigs);
    expect(d.status).toBe("auto_linked");
    expect(d.primaryRepoId).toBe(REPO_A.id);
  });

  it("LLM-only signals → engine returns needs_review at best (never auto_linked)", () => {
    const llm = llmLinksToSignals(
      [
        { repoName: "user-service", filePaths: [], confidence: 1.0 },
        { repoName: "user-service", filePaths: [], confidence: 1.0 },
        { repoName: "user-service", filePaths: [], confidence: 1.0 },
      ],
      [REPO_A],
    );
    const d = decide(llm);
    expect(d.status).not.toBe("auto_linked");
  });

  it("low-confidence-only signals → engine returns unmapped", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "Quarterly Review",
      pageContent: "no code mentioned at all",
      spaceKey: "ENG",
      repos: [REPO_A],
    });
    const d = decide(sigs);
    expect(d.status).toBe("unmapped");
  });

  it("multi-repo: signals targeting two repos with similar weights → needs_review (conflict)", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "user-service vs billing-service",
      pageContent: "https://github.com/acme/user-service and https://github.com/acme/billing-service",
      spaceKey: "ENG",
      repos: [REPO_A, REPO_B],
    });
    const d = decide(sigs);
    expect(d.status).toBe("needs_review");
  });
});
