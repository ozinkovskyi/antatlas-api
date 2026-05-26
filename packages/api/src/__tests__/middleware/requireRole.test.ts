import { vi, describe, it, expect } from "vitest";
import { requireRole } from "../../middleware/requireRole.js";

describe("requireRole middleware (B10)", () => {
  // Direct unit tests for the role-gating hook. Route-level integration
  // is verified separately via the existing route test suites (which
  // already exercise the protected endpoints under Approver/Owner roles).

  function makeRequest(membership: { role: string } | undefined) {
    return { membership } as any; // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  function makeReply() {
    const calls: { code?: number; body?: unknown } = {};
    const reply = {
      code(n: number) {
        calls.code = n;
        return reply;
      },
      send(b: unknown) {
        calls.body = b;
        return reply;
      },
      _calls: calls,
    };
    return reply as ReturnType<typeof reply.code> & { _calls: typeof calls };
  }

  describe("hierarchy semantics", () => {
    it("Owner satisfies Owner requirement → no reply (next handler runs)", async () => {
      const hook = requireRole("Owner");
      const reply = makeReply();
      await hook(makeRequest({ role: "Owner" }), reply as any);
      expect(reply._calls.code).toBeUndefined();
    });

    it("Owner satisfies Approver requirement (inherits down)", async () => {
      const hook = requireRole("Approver");
      const reply = makeReply();
      await hook(makeRequest({ role: "Owner" }), reply as any);
      expect(reply._calls.code).toBeUndefined();
    });

    it("Owner satisfies Viewer requirement", async () => {
      const hook = requireRole("Viewer");
      const reply = makeReply();
      await hook(makeRequest({ role: "Owner" }), reply as any);
      expect(reply._calls.code).toBeUndefined();
    });

    it("Approver satisfies Approver and Viewer, NOT Owner", async () => {
      const reply1 = makeReply();
      await requireRole("Owner")(makeRequest({ role: "Approver" }), reply1 as any);
      expect(reply1._calls.code).toBe(403);

      const reply2 = makeReply();
      await requireRole("Approver")(makeRequest({ role: "Approver" }), reply2 as any);
      expect(reply2._calls.code).toBeUndefined();

      const reply3 = makeReply();
      await requireRole("Viewer")(makeRequest({ role: "Approver" }), reply3 as any);
      expect(reply3._calls.code).toBeUndefined();
    });

    it("Viewer satisfies ONLY Viewer", async () => {
      for (const required of ["Owner", "Approver"] as const) {
        const reply = makeReply();
        await requireRole(required)(makeRequest({ role: "Viewer" }), reply as any);
        expect(reply._calls.code).toBe(403);
      }
      const okReply = makeReply();
      await requireRole("Viewer")(makeRequest({ role: "Viewer" }), okReply as any);
      expect(okReply._calls.code).toBeUndefined();
    });
  });

  describe("error response", () => {
    it("returns 403 with INSUFFICIENT_ROLE + required + actual in body", async () => {
      const reply = makeReply();
      await requireRole("Owner")(makeRequest({ role: "Viewer" }), reply as any);
      expect(reply._calls.code).toBe(403);
      expect(reply._calls.body).toEqual(
        expect.objectContaining({
          error: "INSUFFICIENT_ROLE",
          required: "Owner",
          actual: "Viewer",
        }),
      );
    });

    it("returns 404 ORG_NOT_FOUND when membership is missing (defensive)", async () => {
      // Shouldn't happen if orgContext ran first, but defend against
      // mis-wired routes that forget the prerequisite hook.
      const reply = makeReply();
      await requireRole("Approver")(makeRequest(undefined), reply as any);
      expect(reply._calls.code).toBe(404);
      expect(reply._calls.body).toEqual(
        expect.objectContaining({ error: "ORG_NOT_FOUND" }),
      );
    });
  });
});
