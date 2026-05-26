import { vi, describe, it, expect, beforeEach } from "vitest";
import { recordAuditEvent } from "../../lib/audit.js";

describe("recordAuditEvent", () => {
  // The helper's contract is best-effort: it MUST NOT throw even if the
  // underlying prisma write errors. The user's mutation already committed
  // by the time this fires; an audit-row failure is preferable to a 5xx.

  const mockCreate = vi.fn();
  const prismaShim = {
    orgAuditEvent: { create: mockCreate },
  } as unknown as Parameters<typeof recordAuditEvent>[0]["prisma"];

  beforeEach(() => {
    mockCreate.mockReset();
  });

  it("writes a row with the provided fields", async () => {
    mockCreate.mockResolvedValue({ id: "audit-1" });
    await recordAuditEvent({
      prisma: prismaShim,
      orgId: "org-1",
      userId: "user_X",
      action: "settings.slack.updated",
      metadata: { channel: "#docs" },
    });
    expect(mockCreate).toHaveBeenCalledWith({
      data: {
        orgId: "org-1",
        userId: "user_X",
        action: "settings.slack.updated",
        entityType: null,
        entityId: null,
        metadata: { channel: "#docs" },
      },
    });
  });

  it("accepts a null userId (system-triggered or pre-auth events)", async () => {
    mockCreate.mockResolvedValue({ id: "audit-2" });
    await recordAuditEvent({
      prisma: prismaShim,
      orgId: "org-1",
      userId: null,
      action: "system.event",
    });
    expect(mockCreate.mock.calls[0][0].data.userId).toBeNull();
  });

  it("swallows write errors instead of bubbling them", async () => {
    mockCreate.mockRejectedValue(new Error("db down"));
    // No throw — the helper logs and returns.
    await expect(
      recordAuditEvent({
        prisma: prismaShim,
        orgId: "org-1",
        userId: "user_X",
        action: "settings.freshness.updated",
      }),
    ).resolves.toBeUndefined();
  });

  it("passes entityType and entityId through when provided", async () => {
    mockCreate.mockResolvedValue({ id: "audit-3" });
    await recordAuditEvent({
      prisma: prismaShim,
      orgId: "org-1",
      userId: "user_X",
      action: "champion.created",
      entityType: "champion",
      entityId: "ch-42",
    });
    const call = mockCreate.mock.calls[0][0];
    expect(call.data.entityType).toBe("champion");
    expect(call.data.entityId).toBe("ch-42");
  });
});
