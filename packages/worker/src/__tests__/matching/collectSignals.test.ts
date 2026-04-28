import { describe, it, expect } from "vitest";
import { decide } from "@antatlas/shared";
import {
  collectDeterministicSignals,
  collectSpecSignals,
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

describe("collectDeterministicSignals — service_name (space key alignment)", () => {
  const repoUserService = {
    id: "r-us",
    name: "user-service",
    fullName: "acme/user-service",
    files: [{ id: "f", path: "src/x.ts" }],
  };
  const repoApiGateway = {
    id: "r-ag",
    name: "api-gateway",
    fullName: "acme/api-gateway",
    files: [{ id: "f", path: "src/x.ts" }],
  };
  const repoRapidoc = {
    id: "r-rd",
    name: "rapidoc",
    fullName: "acme/rapidoc",
    files: [{ id: "f", path: "src/x.ts" }],
  };

  it("fires for legitimate prefix space key (PAY → payments)", () => {
    const repoPayments = { id: "r-p", name: "payments", fullName: "a/payments", files: [{ id: "f", path: "x.ts" }] };
    const sigs = collectDeterministicSignals({
      pageTitle: "Doc",
      pageContent: "no code here",
      spaceKey: "PAY",
      repos: [repoPayments],
    });
    expect(sigs.find((s) => s.type === "service_name" && s.repoId === "r-p")).toBeDefined();
  });

  it("fires for compound-name → prefix space (USER → user-service)", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "Doc",
      pageContent: "",
      spaceKey: "USER",
      repos: [repoUserService],
    });
    expect(sigs.find((s) => s.type === "service_name" && s.repoId === "r-us")).toBeDefined();
  });

  it("fires for short space key prefix matching repo (API → api-gateway)", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "Doc",
      pageContent: "",
      spaceKey: "API",
      repos: [repoApiGateway],
    });
    expect(sigs.find((s) => s.type === "service_name" && s.repoId === "r-ag")).toBeDefined();
  });

  it("does NOT fire on coincidental 4-char overlap (API-platform space ↔ api-gateway repo)", () => {
    // Regression for the audit-flagged 4-char-prefix bug. Both share "api"
    // but neither is a prefix of the other after normalization.
    const sigs = collectDeterministicSignals({
      pageTitle: "Doc",
      pageContent: "",
      spaceKey: "API-platform",
      repos: [repoApiGateway],
    });
    expect(sigs.find((s) => s.type === "service_name")).toBeUndefined();
  });

  it("does NOT fire on mid-word substring (API space ↔ rapidoc repo)", () => {
    const sigs = collectDeterministicSignals({
      pageTitle: "Doc",
      pageContent: "",
      spaceKey: "API",
      repos: [repoRapidoc],
    });
    expect(sigs.find((s) => s.type === "service_name")).toBeUndefined();
  });

  it("does NOT fire when normalized lengths are too short (AP → ap-tools)", () => {
    const repo = { id: "r-x", name: "ap-tools", fullName: "a/ap-tools", files: [{ id: "f", path: "x.ts" }] };
    const sigs = collectDeterministicSignals({
      pageTitle: "Doc",
      pageContent: "",
      spaceKey: "AP",
      repos: [repo],
    });
    expect(sigs.find((s) => s.type === "service_name")).toBeUndefined();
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

// ── N1: spec signal collection ────────────────────────────────────────

const SPEC_PAYMENTS = {
  id: "spec-1",
  title: "Payments API",
  endpoints: ["/payments", "/payments/{id}", "/refunds"],
  schemas: ["Payment", "Refund", "go"],
  operationIds: ["listPayments", "getPayment", "createRefund"],
};

describe("collectSpecSignals — endpoint matches", () => {
  it("emits a spec_endpoint signal when content mentions a known path", () => {
    const sigs = collectSpecSignals(
      "POST `/payments` triggers a charge — see also /payments/{id}",
      [SPEC_PAYMENTS],
    );
    const endpoints = sigs.filter((s) => s.type === "spec_endpoint");
    expect(endpoints.map((s) => s.value)).toEqual(
      expect.arrayContaining(["/payments", "/payments/{id}"]),
    );
    for (const s of endpoints) {
      expect(s.specId).toBe(SPEC_PAYMENTS.id);
      expect(s.weight).toBeGreaterThanOrEqual(0.9);
    }
  });

  it("does not double-fire for the same endpoint mentioned twice", () => {
    const sigs = collectSpecSignals("/payments here, /payments again", [SPEC_PAYMENTS]);
    const matches = sigs.filter((s) => s.type === "spec_endpoint" && s.value === "/payments");
    expect(matches).toHaveLength(1);
  });

  it("respects word boundaries — '/paymentsX' does not match '/payments'", () => {
    const sigs = collectSpecSignals("see /paymentsExtra for the legacy path", [SPEC_PAYMENTS]);
    expect(sigs.filter((s) => s.type === "spec_endpoint" && s.value === "/payments")).toHaveLength(0);
  });
});

describe("collectSpecSignals — operationId matches", () => {
  it("emits an operation_id signal for an exact identifier match", () => {
    const sigs = collectSpecSignals(
      "Use `listPayments` to enumerate, then call createRefund.",
      [SPEC_PAYMENTS],
    );
    expect(sigs.filter((s) => s.type === "operation_id").map((s) => s.value)).toEqual(
      expect.arrayContaining(["listPayments", "createRefund"]),
    );
  });

  it("does not match operationIds embedded in other identifiers", () => {
    const sigs = collectSpecSignals("listPaymentsFiltered is custom", [SPEC_PAYMENTS]);
    expect(sigs.find((s) => s.type === "operation_id" && s.value === "listPayments")).toBeUndefined();
  });
});

describe("collectSpecSignals — schema matches", () => {
  it("emits spec_schema for a PascalCase schema name when mentioned in content", () => {
    const sigs = collectSpecSignals("A Payment resource has a refund field.", [SPEC_PAYMENTS]);
    expect(sigs.find((s) => s.type === "spec_schema" && s.value === "Payment")).toBeDefined();
  });

  it("skips lowercase / generic identifier-like names that would overmatch in prose", () => {
    // "go" is in the schemas list but lowercase + 2 chars → must be skipped
    const sigs = collectSpecSignals("we can go now", [SPEC_PAYMENTS]);
    expect(sigs.find((s) => s.type === "spec_schema" && s.value === "go")).toBeUndefined();
  });
});

describe("collectSpecSignals — engine integration", () => {
  it("a doc that mentions only spec paths still produces a confident match against that spec", () => {
    const sigs = collectSpecSignals(
      "GET /payments and POST /payments — operationId listPayments",
      [SPEC_PAYMENTS],
    );
    const decision = decide(sigs);
    expect(decision.status).toBe("auto_linked");
    expect(decision.primarySpecId).toBe(SPEC_PAYMENTS.id);
  });

  it("returns nothing when the spec list is empty (no specs in org)", () => {
    expect(collectSpecSignals("/payments", [])).toEqual([]);
  });
});
