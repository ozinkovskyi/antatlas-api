import { describe, it, expect } from "vitest";
import { isLikelySpecPath, parseSpec } from "../../parsers/openapi.js";

const OPENAPI_YAML = `
openapi: 3.0.0
info:
  title: Payments API
  version: 1.2.0
paths:
  /payments:
    get:
      operationId: listPayments
      summary: list
    post:
      operationId: createPayment
  /payments/{id}:
    get:
      operationId: getPayment
components:
  schemas:
    Payment:
      type: object
    PaymentRequest:
      type: object
`;

const SWAGGER_JSON = JSON.stringify({
  swagger: "2.0",
  info: { title: "Legacy API", version: "1.0.0" },
  paths: {
    "/users": {
      get: { operationId: "listUsers" },
    },
  },
  definitions: {
    User: { type: "object" },
  },
});

describe("isLikelySpecPath", () => {
  it.each([
    "openapi.yaml",
    "swagger.json",
    "api/openapi.yml",
    "specs/payments.openapi.yaml",
    "docs/billing-openapi.json",
  ])("recognizes %s as a spec file", (path) => {
    expect(isLikelySpecPath(path)).toBe(true);
  });

  it.each([
    "src/index.ts",
    "openapi.txt",
    "README.md",
    "config.yaml",
    "openapi-old.yaml.bak",
  ])("rejects %s", (path) => {
    expect(isLikelySpecPath(path)).toBe(false);
  });
});

describe("parseSpec — OpenAPI 3.x YAML", () => {
  it("extracts title, endpoints, operationIds, and component schemas", () => {
    const summary = parseSpec(OPENAPI_YAML, "openapi.yaml");
    expect(summary).not.toBeNull();
    expect(summary!.title).toBe("Payments API");
    expect(summary!.version).toBe("1.2.0");
    expect(summary!.endpoints).toEqual(["/payments", "/payments/{id}"]);
    expect(summary!.operationIds).toEqual(
      expect.arrayContaining(["listPayments", "createPayment", "getPayment"]),
    );
    expect(summary!.schemas).toEqual(expect.arrayContaining(["Payment", "PaymentRequest"]));
  });
});

describe("parseSpec — Swagger 2.0 JSON", () => {
  it("uses definitions for the schema list", () => {
    const summary = parseSpec(SWAGGER_JSON, "swagger.json");
    expect(summary).not.toBeNull();
    expect(summary!.title).toBe("Legacy API");
    expect(summary!.endpoints).toEqual(["/users"]);
    expect(summary!.operationIds).toEqual(["listUsers"]);
    expect(summary!.schemas).toEqual(["User"]);
  });
});

describe("parseSpec — graceful failure", () => {
  it("returns null on malformed YAML", () => {
    expect(parseSpec(": :: not a yaml ::", "openapi.yaml")).toBeNull();
  });

  it("returns null on a file that's valid YAML but missing spec markers", () => {
    expect(parseSpec("hello: world", "openapi.yaml")).toBeNull();
  });

  it("returns null on a file that has no info/paths/components", () => {
    expect(parseSpec(JSON.stringify({ ignored: true }), "openapi.json")).toBeNull();
  });
});
