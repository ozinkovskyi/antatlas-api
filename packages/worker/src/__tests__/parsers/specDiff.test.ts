import { describe, it, expect } from "vitest";
import { diffSpecs } from "../../parsers/specDiff.js";

const SPEC_BEFORE = `
openapi: 3.0.0
info:
  title: Orders API
  version: 1.0.0
paths:
  /orders:
    get:
      operationId: listOrders
    post:
      operationId: createOrder
  /orders/{id}:
    get:
      operationId: getOrder
components:
  schemas:
    Order:
      type: object
`;

// SPEC_BEFORE has /orders + /orders/{id}. SPEC_AFTER_REMOVED drops the
// /orders/{id} path entirely.
const SPEC_AFTER_REMOVED = `
openapi: 3.0.0
info:
  title: Orders API
  version: 1.0.0
paths:
  /orders:
    get:
      operationId: listOrders
    post:
      operationId: createOrder
components:
  schemas:
    Order:
      type: object
`;

const SPEC_AFTER_ADDED = `
openapi: 3.0.0
info:
  title: Orders API
  version: 1.0.0
paths:
  /orders:
    get:
      operationId: listOrders
    post:
      operationId: createOrder
  /orders/{id}:
    get:
      operationId: getOrder
  /orders/{id}/refund:
    post:
      operationId: refundOrder
components:
  schemas:
    Order:
      type: object
`;

describe("diffSpecs — endpoint adds/removes (P1.3b)", () => {
  it("emits endpoint_removed when an endpoint disappears", () => {
    const entries = diffSpecs(SPEC_BEFORE, SPEC_AFTER_REMOVED, "openapi.yaml");
    const removed = entries.filter((e) => e.changeType === "endpoint_removed");
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({
      changeType: "endpoint_removed",
      pointer: "GET /orders/{id}",
      after: null,
    });
  });

  it("emits endpoint_added for a brand-new endpoint", () => {
    const entries = diffSpecs(SPEC_BEFORE, SPEC_AFTER_ADDED, "openapi.yaml");
    const added = entries.filter((e) => e.changeType === "endpoint_added");
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      changeType: "endpoint_added",
      pointer: "POST /orders/{id}/refund",
      before: null,
    });
  });

  it("emits no entries when before and after are identical", () => {
    expect(diffSpecs(SPEC_BEFORE, SPEC_BEFORE, "openapi.yaml")).toEqual([]);
  });

  it("treats null before as all-additions (new spec file)", () => {
    const entries = diffSpecs(null, SPEC_BEFORE, "openapi.yaml");
    const types = entries.map((e) => e.changeType);
    expect(types.every((t) => t === "endpoint_added")).toBe(true);
    expect(entries.length).toBeGreaterThan(0);
  });

  it("returns empty array when after fails to parse (broken HEAD spec)", () => {
    expect(diffSpecs(SPEC_BEFORE, ":: not yaml ::", "openapi.yaml")).toEqual([]);
  });

  it("treats unparseable before as null (whole spec is fresh additions)", () => {
    const entries = diffSpecs(":: not yaml ::", SPEC_BEFORE, "openapi.yaml");
    expect(entries.every((e) => e.changeType === "endpoint_added")).toBe(true);
    expect(entries.length).toBeGreaterThan(0);
  });
});

// P3.B.5 — extended differ: params, response shape, auth, schema fields.

describe("diffSpecs — param changes (P3.B.5)", () => {
  it("emits param_required_added when a param flips from optional to required (BREAKING)", () => {
    const before = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get:
      parameters:
        - { name: limit, in: query, required: false, schema: { type: integer } }
`;
    const after = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get:
      parameters:
        - { name: limit, in: query, required: true, schema: { type: integer } }
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      changeType: "param_required_added",
      pointer: "GET /orders#limit",
      before: { endpoint: "GET /orders", param: "limit", required: false },
      after: { endpoint: "GET /orders", param: "limit", required: true },
    });
  });

  it("emits param_added when a brand-new param is introduced", () => {
    const before = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get: {}
`;
    const after = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get:
      parameters:
        - { name: cursor, in: query, required: false, schema: { type: string } }
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    expect(entries.map((e) => e.changeType)).toContain("param_added");
    const added = entries.find((e) => e.changeType === "param_added");
    expect(added!.pointer).toBe("GET /orders#cursor");
  });

  it("emits param_removed when a param disappears", () => {
    const before = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get:
      parameters:
        - { name: legacy, in: query, required: false, schema: { type: string } }
`;
    const after = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get: {}
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    expect(entries.map((e) => e.changeType)).toContain("param_removed");
    const removed = entries.find((e) => e.changeType === "param_removed");
    expect(removed!.pointer).toBe("GET /orders#legacy");
  });
});

describe("diffSpecs — response shape changes (P3.B.5)", () => {
  it("emits response_shape_changed when top-level response keys differ at the same status", () => {
    const before = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get:
      responses:
        '200':
          content:
            application/json:
              schema:
                type: object
                properties:
                  id: { type: string }
                  total: { type: integer }
`;
    const after = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get:
      responses:
        '200':
          content:
            application/json:
              schema:
                type: object
                properties:
                  id: { type: string }
                  total: { type: integer }
                  currency: { type: string }
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    const change = entries.find((e) => e.changeType === "response_shape_changed");
    expect(change).toBeDefined();
    expect(change!.pointer).toBe("GET /orders@200");
    expect((change!.before as { keys: string[] }).keys).toEqual(["id", "total"]);
    expect((change!.after as { keys: string[] }).keys).toEqual(["currency", "id", "total"]);
  });

  it("does NOT emit response_shape_changed for added/removed status codes (those are different scope)", () => {
    const before = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get:
      responses:
        '200':
          content:
            application/json:
              schema: { type: object, properties: { id: { type: string } } }
`;
    const after = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get:
      responses:
        '200':
          content:
            application/json:
              schema: { type: object, properties: { id: { type: string } } }
        '404':
          content:
            application/json:
              schema: { type: object, properties: { error: { type: string } } }
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    expect(entries.filter((e) => e.changeType === "response_shape_changed")).toHaveLength(0);
  });
});

describe("diffSpecs — auth changes (P3.B.5)", () => {
  it("emits auth_requirement_changed when the security scheme set on an endpoint changes", () => {
    const before = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /admin/users:
    get:
      security:
        - apiKeyAuth: []
`;
    const after = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /admin/users:
    get:
      security:
        - bearerAuth: []
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    const change = entries.find((e) => e.changeType === "auth_requirement_changed");
    expect(change).toBeDefined();
    expect(change!.pointer).toBe("GET /admin/users");
    expect((change!.before as { authSchemes: string[] }).authSchemes).toEqual(["apiKeyAuth"]);
    expect((change!.after as { authSchemes: string[] }).authSchemes).toEqual(["bearerAuth"]);
  });

  it("emits auth_requirement_changed when auth is added to a previously-public endpoint", () => {
    const before = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /public:
    get: {}
`;
    const after = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /public:
    get:
      security:
        - apiKeyAuth: []
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    expect(entries.map((e) => e.changeType)).toContain("auth_requirement_changed");
  });
});

describe("diffSpecs — schema field changes (P3.B.5)", () => {
  it("emits schema_field_added / schema_field_removed", () => {
    const before = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths: {}
components:
  schemas:
    User:
      type: object
      properties:
        id: { type: string }
        name: { type: string }
`;
    const after = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths: {}
components:
  schemas:
    User:
      type: object
      properties:
        id: { type: string }
        email: { type: string }
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    const added = entries.find((e) => e.changeType === "schema_field_added");
    const removed = entries.find((e) => e.changeType === "schema_field_removed");
    expect(added).toMatchObject({ pointer: "User.email", after: { schema: "User", field: "email", type: "string" } });
    expect(removed).toMatchObject({ pointer: "User.name", before: { schema: "User", field: "name", type: "string" } });
  });

  it("emits schema_field_type_changed when a kept field's type changes (BREAKING)", () => {
    const before = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths: {}
components:
  schemas:
    Order:
      type: object
      properties:
        total: { type: integer }
`;
    const after = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths: {}
components:
  schemas:
    Order:
      type: object
      properties:
        total: { type: string }
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    const change = entries.find((e) => e.changeType === "schema_field_type_changed");
    expect(change).toMatchObject({
      pointer: "Order.total",
      before: { schema: "Order", field: "total", type: "integer" },
      after: { schema: "Order", field: "total", type: "string" },
    });
  });

  it("does NOT emit schema_field_type_changed when the type string is unchanged", () => {
    const before = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths: {}
components:
  schemas:
    User:
      type: object
      properties:
        id: { type: string }
`;
    const entries = diffSpecs(before, before, "openapi.yaml");
    expect(entries).toEqual([]);
  });
});
