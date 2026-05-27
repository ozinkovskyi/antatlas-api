import { describe, it, expect } from "vitest";
import { isSessionPending } from "../../plugins/auth.js";

// S1 fix — pin the pending-session detection. The authenticate hook
// rejects sessions where Clerk's JWT carries `sts: "pending"` so a
// half-authenticated user (e.g. blocked on the `choose-organization`
// session task) can't reach any route. ADR-001 explains why we don't
// try to recover from this state inside AntAtlas.

describe("isSessionPending — auth plugin guard", () => {
  it("returns true when sessionClaims.sts === 'pending'", () => {
    expect(isSessionPending({ sts: "pending" })).toBe(true);
  });

  it("returns false on an active session", () => {
    expect(isSessionPending({ sts: "active" })).toBe(false);
  });

  it("returns false when sessionClaims is null (no JWT)", () => {
    expect(isSessionPending(null)).toBe(false);
  });

  it("returns false when sessionClaims is undefined (anonymous request)", () => {
    expect(isSessionPending(undefined)).toBe(false);
  });

  it("returns false when sts claim is absent (older JWT format)", () => {
    expect(isSessionPending({})).toBe(false);
  });

  it("returns false when sts has any other value (forward-compat)", () => {
    // If Clerk adds a new status like `expired` or `paused`, this guard
    // shouldn't false-positive on it — only `pending` is the documented
    // half-authenticated state.
    expect(isSessionPending({ sts: "expired" })).toBe(false);
    expect(isSessionPending({ sts: "paused" })).toBe(false);
  });
});
