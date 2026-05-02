import { describe, it, expect } from "vitest";
import { classifyPath, CATEGORY_WEIGHTS, RELEVANCE_THRESHOLD } from "../index.js";

// P1.2c — table-driven coverage for the path classifier. Every FileCategory
// must have at least 3 path fixtures; precedence-sensitive paths
// (e.g. "routes/foo.test.ts") get explicit assertions.

describe("classifyPath", () => {
  describe("API", () => {
    const cases = [
      "openapi.yaml",
      "docs/api/openapi.yml",
      "swagger.json",
      "asyncapi-v2.yaml",
      "routes/users.ts",
      "src/handlers/orders.ts",
      "controllers/PaymentController.ts",
      "endpoints/v1/health.ts",
    ];
    for (const path of cases) {
      it(`classifies ${path} as api`, () => {
        expect(classifyPath(path)).toBe("api");
      });
    }
  });

  describe("SCHEMA", () => {
    const cases = [
      "schema.prisma",
      "packages/shared/prisma/schema.prisma",
      "src/schema.graphql",
      "proto/order.proto",
      "migrations/001_init.sql",
      "packages/shared/prisma/migrations/20260501_init/migration.sql",
    ];
    for (const path of cases) {
      it(`classifies ${path} as schema`, () => {
        expect(classifyPath(path)).toBe("schema");
      });
    }
  });

  describe("DOC", () => {
    const cases = [
      "README.md",
      "docs/architecture.md",
      "docs/runbooks/oncall.mdx",
      "CHANGELOG.md",
      "src/payments/README.rst",
    ];
    for (const path of cases) {
      it(`classifies ${path} as doc`, () => {
        expect(classifyPath(path)).toBe("doc");
      });
    }
  });

  describe("TEST", () => {
    const cases = [
      "src/payments.test.ts",
      "packages/api/src/__tests__/routes/orders.test.ts",
      "tests/integration/billing.spec.ts",
      "cypress/integration/checkout.cy.ts",
      "e2e/login.test.ts",
      "src/payments_test.go",
      "src/orders.spec.tsx",
    ];
    for (const path of cases) {
      it(`classifies ${path} as test`, () => {
        expect(classifyPath(path)).toBe("test");
      });
    }
  });

  describe("CONFIG", () => {
    const cases = [
      "Dockerfile",
      "docker-compose.yml",
      "vite.config.ts",
      "tsconfig.json",
      "tsconfig.build.json",
      "package.json",
      "pnpm-lock.yaml",
      ".env",
      ".env.production",
    ];
    for (const path of cases) {
      it(`classifies ${path} as config`, () => {
        expect(classifyPath(path)).toBe("config");
      });
    }
  });

  describe("INFRA", () => {
    const cases = [
      "terraform/main.tf",
      "infra/foo.tf",
      "k8s/deployment.yaml",
      "helm/values.yaml",
      "charts/payments/values.yaml",
      ".github/workflows/ci.yml",
      "Makefile",
    ];
    for (const path of cases) {
      it(`classifies ${path} as infra`, () => {
        expect(classifyPath(path)).toBe("infra");
      });
    }
  });

  describe("OTHER (fallback)", () => {
    const cases = [
      "src/utils/random.ts",
      "src/payments/orderService.go",
      "lib/parser.py",
      "src/components/Button.tsx",
    ];
    for (const path of cases) {
      it(`classifies ${path} as other`, () => {
        expect(classifyPath(path)).toBe("other");
      });
    }
  });

  describe("precedence (TEST > API to avoid misclassifying test files)", () => {
    it("classifies routes/foo.test.ts as test (not api)", () => {
      expect(classifyPath("routes/foo.test.ts")).toBe("test");
    });
    it("classifies handlers/billing.spec.ts as test (not api)", () => {
      expect(classifyPath("handlers/billing.spec.ts")).toBe("test");
    });
    it("classifies controllers/__tests__/payments.ts as test (not api)", () => {
      expect(classifyPath("controllers/__tests__/payments.ts")).toBe("test");
    });
  });
});

describe("CATEGORY_WEIGHTS / RELEVANCE_THRESHOLD", () => {
  it("has the canonical weight table", () => {
    expect(CATEGORY_WEIGHTS).toEqual({
      api: 1.0,
      schema: 0.9,
      doc: 0.6,
      other: 0.5,
      config: 0.4,
      infra: 0.3,
      test: 0.1,
    });
  });

  it("RELEVANCE_THRESHOLD is 0.4 (matches Filter 2 in the freshness algorithm)", () => {
    expect(RELEVANCE_THRESHOLD).toBe(0.4);
  });

  it("test weight is below the relevance threshold (test-only commits don't drift docs)", () => {
    expect(CATEGORY_WEIGHTS.test).toBeLessThan(RELEVANCE_THRESHOLD);
  });

  it("config weight is exactly at the threshold (boundary case)", () => {
    expect(CATEGORY_WEIGHTS.config).toBe(RELEVANCE_THRESHOLD);
  });
});
