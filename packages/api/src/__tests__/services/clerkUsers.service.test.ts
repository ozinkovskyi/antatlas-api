import { vi, describe, it, expect, beforeEach } from "vitest";

const mockGetUserList = vi.hoisted(() => vi.fn());
vi.mock("@clerk/fastify", () => ({
  clerkClient: {
    users: { getUserList: mockGetUserList },
  },
}));

import {
  resolveClerkUsers,
  _clearClerkUserCacheForTests,
} from "../../services/clerkUsers.service.js";

describe("resolveClerkUsers", () => {
  beforeEach(() => {
    mockGetUserList.mockReset();
    _clearClerkUserCacheForTests();
  });

  it("resolves a batch of ids to display names", async () => {
    mockGetUserList.mockResolvedValue({
      data: [
        {
          id: "user_A",
          firstName: "Alice",
          lastName: "Lee",
          username: null,
          emailAddresses: [{ emailAddress: "alice@acme.com" }],
        },
        {
          id: "user_B",
          firstName: null,
          lastName: null,
          username: "bob42",
          emailAddresses: [{ emailAddress: "bob@acme.com" }],
        },
      ],
    });
    const out = await resolveClerkUsers(["user_A", "user_B"]);
    expect(out.get("user_A")).toEqual({
      clerkUserId: "user_A",
      displayName: "Alice Lee",
      email: "alice@acme.com",
    });
    expect(out.get("user_B")?.displayName).toBe("bob42");
  });

  it("falls back to email when no name/username", async () => {
    mockGetUserList.mockResolvedValue({
      data: [
        {
          id: "user_C",
          firstName: null,
          lastName: null,
          username: null,
          emailAddresses: [{ emailAddress: "c@x.com" }],
        },
      ],
    });
    const out = await resolveClerkUsers(["user_C"]);
    expect(out.get("user_C")?.displayName).toBe("c@x.com");
  });

  it("falls back to raw clerkUserId on Clerk API error (uncached for retry)", async () => {
    mockGetUserList.mockRejectedValue(new Error("clerk 503"));
    const first = await resolveClerkUsers(["user_X"]);
    expect(first.get("user_X")?.displayName).toBe("user_X");

    // Second call must re-hit Clerk (no cached fallback). Set up a happy
    // response to prove it retried.
    mockGetUserList.mockResolvedValue({
      data: [{ id: "user_X", firstName: "Xander", lastName: null, emailAddresses: [] }],
    });
    const second = await resolveClerkUsers(["user_X"]);
    expect(second.get("user_X")?.displayName).toBe("Xander");
    expect(mockGetUserList).toHaveBeenCalledTimes(2);
  });

  it("caches a missing user (Clerk returned no row) so we don't re-query for deleted users", async () => {
    // First call: Clerk returns nothing for user_Z (deleted).
    mockGetUserList.mockResolvedValue({ data: [] });
    const first = await resolveClerkUsers(["user_Z"]);
    expect(first.get("user_Z")?.displayName).toBe("user_Z");

    // Second call within TTL: do not hit Clerk again.
    mockGetUserList.mockClear();
    const second = await resolveClerkUsers(["user_Z"]);
    expect(second.get("user_Z")?.displayName).toBe("user_Z");
    expect(mockGetUserList).not.toHaveBeenCalled();
  });

  it("deduplicates input and only fetches unique ids", async () => {
    mockGetUserList.mockResolvedValue({
      data: [
        { id: "user_A", firstName: "Alice", lastName: null, emailAddresses: [] },
      ],
    });
    await resolveClerkUsers(["user_A", "user_A", "user_A"]);
    expect(mockGetUserList.mock.calls[0][0].userId).toEqual(["user_A"]);
  });

  it("filters out null/undefined/empty ids", async () => {
    mockGetUserList.mockResolvedValue({ data: [] });
    const out = await resolveClerkUsers([null, undefined, "", "user_A"]);
    expect(out.size).toBeLessThanOrEqual(1);
    if (mockGetUserList.mock.calls.length > 0) {
      expect(mockGetUserList.mock.calls[0][0].userId).toEqual(["user_A"]);
    }
  });

  it("returns an empty map for an empty input array (no Clerk call)", async () => {
    const out = await resolveClerkUsers([]);
    expect(out.size).toBe(0);
    expect(mockGetUserList).not.toHaveBeenCalled();
  });

  it("serves cached entries on second call within TTL", async () => {
    mockGetUserList.mockResolvedValue({
      data: [{ id: "user_A", firstName: "Alice", lastName: null, emailAddresses: [] }],
    });
    await resolveClerkUsers(["user_A"]);
    mockGetUserList.mockClear();
    const second = await resolveClerkUsers(["user_A"]);
    expect(second.get("user_A")?.displayName).toBe("Alice");
    expect(mockGetUserList).not.toHaveBeenCalled();
  });
});
