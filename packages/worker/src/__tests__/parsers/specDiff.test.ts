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
// /orders/{id} path entirely. (Removing just one method on a kept path is
// invisible to the MVP differ — see the documented limitation test below.)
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

describe("diffSpecs (P1.3b)", () => {
  it("emits endpoint_removed when an endpoint disappears", () => {
    const entries = diffSpecs(SPEC_BEFORE, SPEC_AFTER_REMOVED, "openapi.yaml");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      changeType: "endpoint_removed",
      pointer: "/orders/{id}",
      before: { endpoint: "/orders/{id}" },
      after: null,
    });
  });

  // Note: parseSpec dedupes endpoint paths across methods, so adding a 2nd
  // method on an existing path is invisible to this MVP differ. That's a
  // documented limitation; we still detect new paths.

  it("emits endpoint_added for a brand-new endpoint path", () => {
    const entries = diffSpecs(SPEC_BEFORE, SPEC_AFTER_ADDED, "openapi.yaml");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      changeType: "endpoint_added",
      pointer: "/orders/{id}/refund",
      before: null,
      after: { endpoint: "/orders/{id}/refund" },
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

  it("documents MVP scope — does not currently detect param/auth/response changes", () => {
    const beforeWithRequiredParam = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get:
      parameters:
        - name: limit
          in: query
          required: false
          schema: { type: integer }
`;
    const afterWithRequiredParam = `
openapi: 3.0.0
info: { title: x, version: '1' }
paths:
  /orders:
    get:
      parameters:
        - name: limit
          in: query
          required: true
          schema: { type: integer }
`;
    const entries = diffSpecs(beforeWithRequiredParam, afterWithRequiredParam, "openapi.yaml");
    // Documented limitation: param_required_added not yet detected
    expect(entries).toEqual([]);
  });
});
