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

// S3.1 — rename heuristic. A path rename with a stable operationId is a
// non-breaking documentation event: the operation still exists, just under a
// new path. Surfacing it as endpoint_removed + endpoint_added would fire two
// breaking signals against linked docs and is the dominant false positive.

describe("diffSpecs — endpoint rename heuristic (S3.1)", () => {
  it("Fixture A: same operationId across paths → ONE endpoint_renamed, ZERO removed/added", () => {
    const before = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /widgets:
    get:
      operationId: getWidgets
`;
    const after = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /items:
    get:
      operationId: getWidgets
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    expect(entries.filter((e) => e.changeType === "endpoint_renamed")).toEqual([
      {
        changeType: "endpoint_renamed",
        pointer: "GET /widgets → GET /items",
        before: { endpoint: "GET /widgets", operationId: "getWidgets" },
        after: { endpoint: "GET /items", operationId: "getWidgets" },
      },
    ]);
    expect(entries.filter((e) => e.changeType === "endpoint_removed")).toEqual([]);
    expect(entries.filter((e) => e.changeType === "endpoint_added")).toEqual([]);
  });

  it("Fixture B: rename + an unrelated added endpoint → endpoint_renamed + endpoint_added (the unrelated one)", () => {
    const before = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /widgets:
    get: { operationId: getWidgets }
`;
    const after = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /items:
    get: { operationId: getWidgets }
  /admin/items:
    post: { operationId: createAdminItem }
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    const renamed = entries.filter((e) => e.changeType === "endpoint_renamed");
    const added = entries.filter((e) => e.changeType === "endpoint_added");
    const removed = entries.filter((e) => e.changeType === "endpoint_removed");
    expect(renamed).toHaveLength(1);
    expect(renamed[0]!.pointer).toBe("GET /widgets → GET /items");
    expect(added).toHaveLength(1);
    expect(added[0]!.pointer).toBe("POST /admin/items");
    expect(removed).toHaveLength(0);
  });

  it("Fixture C-1: missing operationId on either side → NO rename collapse (stays REMOVED + ADDED)", () => {
    const before = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /widgets:
    get: {}
`;
    const after = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /items:
    get: {}
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    expect(entries.filter((e) => e.changeType === "endpoint_renamed")).toEqual([]);
    expect(entries.some((e) => e.changeType === "endpoint_removed" && e.pointer === "GET /widgets")).toBe(true);
    expect(entries.some((e) => e.changeType === "endpoint_added" && e.pointer === "GET /items")).toBe(true);
  });

  it("Fixture C-2: operationId appears only on the removed side → NO rename collapse", () => {
    // The "after" endpoint is missing operationId, so we don't have a stable
    // identity to pair with. Treat as plain removed + added.
    const before = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /widgets:
    get: { operationId: getWidgets }
`;
    const after = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /items:
    get: {}
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    expect(entries.filter((e) => e.changeType === "endpoint_renamed")).toEqual([]);
  });

  it("Fixture C-3: same operationId reused on both sides ambiguously (2:1) → NO collapse, surface as REMOVED + ADDED", () => {
    // Two removed endpoints share operationId X; only one added side has X.
    // We can't decide which of the two removed maps to the add, so we DO NOT
    // collapse — leaving the breaking signals visible is safer than guessing.
    const before = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /widgets:
    get: { operationId: getWidgets }
  /old-widgets:
    get: { operationId: getWidgets }
`;
    const after = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /items:
    get: { operationId: getWidgets }
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    expect(entries.filter((e) => e.changeType === "endpoint_renamed")).toEqual([]);
    expect(entries.filter((e) => e.changeType === "endpoint_removed")).toHaveLength(2);
    expect(entries.filter((e) => e.changeType === "endpoint_added")).toHaveLength(1);
  });

  it("Fixture C-4: rename collapses across different HTTP methods if operationId matches", () => {
    // E.g. an API maintainer changes GET /resource to POST /resource (re-keys
    // the operation). operationId is stable, so it counts as a rename.
    const before = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /widgets:
    get: { operationId: getWidgets }
`;
    const after = `
openapi: 3.0.0
info: { title: Widgets, version: 1.0.0 }
paths:
  /widgets:
    post: { operationId: getWidgets }
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    expect(entries.filter((e) => e.changeType === "endpoint_renamed")).toEqual([
      {
        changeType: "endpoint_renamed",
        pointer: "GET /widgets → POST /widgets",
        before: { endpoint: "GET /widgets", operationId: "getWidgets" },
        after: { endpoint: "POST /widgets", operationId: "getWidgets" },
      },
    ]);
  });
});

// S3.2 — spec-regen no-op detection. Specs frequently come from a code-gen
// tool that re-emits with different key order or different formatting on
// every CI run. Those byte-different but semantically-identical regens must
// produce ZERO SpecChangeSignal rows so the dashboard doesn't show ghost drift.
// The differ parses both sides into normalized structures before comparing,
// so this property holds by construction — these fixtures guard against a
// regression that switches the differ to a string compare.

describe("diffSpecs — spec-regen no-op detection (S3.2)", () => {
  it("Fixture D: keys reordered top-to-bottom, semantics identical → zero signals (JSON)", () => {
    const before = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Orders", version: "1.0.0" },
      paths: {
        "/orders": {
          get: { operationId: "listOrders", responses: { "200": {} } },
          post: { operationId: "createOrder", responses: { "201": {} } },
        },
        "/orders/{id}": {
          get: { operationId: "getOrder", responses: { "200": {} } },
        },
      },
    });
    const after = JSON.stringify({
      // top-level keys reordered
      info: { version: "1.0.0", title: "Orders" },   // nested keys reordered
      openapi: "3.0.0",
      paths: {
        // path keys reordered
        "/orders/{id}": {
          get: { responses: { "200": {} }, operationId: "getOrder" },
        },
        "/orders": {
          // method keys reordered + per-op keys reordered
          post: { responses: { "201": {} }, operationId: "createOrder" },
          get: { responses: { "200": {} }, operationId: "listOrders" },
        },
      },
    });
    expect(diffSpecs(before, after, "openapi.json")).toEqual([]);
  });

  it("Fixture E: comment-only delta in YAML → zero signals", () => {
    const before = `
openapi: 3.0.0
info: { title: Orders, version: 1.0.0 }
paths:
  /orders:
    get:
      operationId: listOrders
      responses: { "200": {} }
`;
    const after = `
# updated by regen at 2026-05-11
openapi: 3.0.0
info: { title: Orders, version: 1.0.0 }     # human-friendly title
paths:
  /orders:
    get:
      # listing endpoint — kept here for legacy consumers
      operationId: listOrders
      responses: { "200": {} }
`;
    expect(diffSpecs(before, after, "openapi.yaml")).toEqual([]);
  });

  it("Fixture F: real semantic change in a reordered file → signal still emitted", () => {
    // The before/after specs have keys reordered (which would let a naive
    // no-op detector erase the real change). The real change: a NEW required
    // parameter on POST /orders — that's a BREAKING change and must surface.
    const before = `
openapi: 3.0.0
info: { title: Orders, version: 1.0.0 }
paths:
  /orders:
    post:
      operationId: createOrder
      parameters:
        - { name: idempotencyKey, in: header, required: false }
      responses: { "201": {} }
`;
    const after = `
openapi: 3.0.0
paths:
  /orders:
    post:
      responses: { "201": {} }
      parameters:
        - { name: idempotencyKey, in: header, required: true }   # NOW required
      operationId: createOrder
info: { version: 1.0.0, title: Orders }
`;
    const entries = diffSpecs(before, after, "openapi.yaml");
    const breaking = entries.filter((e) => e.changeType === "param_required_added");
    expect(breaking).toHaveLength(1);
    expect(breaking[0]!.pointer).toBe("POST /orders#idempotencyKey");
  });

  it("Fixture G: identical files (byte-for-byte) → zero signals (sanity)", () => {
    const yaml = `
openapi: 3.0.0
info: { title: Foo, version: 1.0.0 }
paths:
  /a:
    get: { operationId: a, responses: { "200": {} } }
`;
    expect(diffSpecs(yaml, yaml, "openapi.yaml")).toEqual([]);
  });
});
