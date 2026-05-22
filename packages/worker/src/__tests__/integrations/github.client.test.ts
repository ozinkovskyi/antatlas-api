import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getFileTree } from "../../integrations/github.client.js";

// Minimal coverage for github.client functions. Most are exercised
// indirectly via ingestRepos / backfillRepoChangeEvents tests; this file
// pins behaviors that aren't easily testable through those paths.

describe("getFileTree — truncation handling (Win #9)", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Pre-fix: getFileTree silently returned a partial tree when GitHub set
  // `truncated=true` (repos > 100K files / 7MB). The freshness picture for
  // such a repo would be incomplete and undetectable. Post-fix: throw so
  // the caller's try/catch in ingestRepos records the skip explicitly.
  it("throws when GitHub returns truncated=true", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          tree: [
            { path: "src/a.ts", type: "blob", sha: "sha-a", size: 100 },
            { path: "src/b.ts", type: "blob", sha: "sha-b", size: 200 },
          ],
          truncated: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await expect(
      getFileTree("token", "acme", "giant-repo", "main"),
    ).rejects.toThrow(/truncated/i);
  });

  it("returns the tree when truncated=false (happy path)", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          tree: [
            { path: "src/a.ts", type: "blob", sha: "sha-a", size: 100 },
            { path: "src/dir", type: "tree", sha: "sha-dir" },
            { path: "src/b.ts", type: "blob", sha: "sha-b", size: 200 },
          ],
          truncated: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const result = await getFileTree("token", "acme", "small-repo", "main");
    // Filter still drops non-blob entries.
    expect(result.map((f) => f.path)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("throws on non-OK response (existing behavior — regression guard)", async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Response("not found", { status: 404 }),
    );

    await expect(
      getFileTree("token", "acme", "missing-repo", "main"),
    ).rejects.toThrow(/404/);
  });
});
