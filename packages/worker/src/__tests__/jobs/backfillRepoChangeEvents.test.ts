import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  repoChangeEvent: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn().mockImplementation(({ data }: { data: { commitSha: string } }) =>
      Promise.resolve({ id: `evt-${data.commitSha}` }),
    ),
    update: vi.fn().mockResolvedValue({}),
    // findMany now serves TWO call sites (in this order):
    //   1) Win #4 bulk-dedup at the START of the main walk (when commits.length > 0)
    //   2) Legacy enrichment pass at the END
    // Default empty so tests that don't care still no-op. Per-test override
    // via mockResolvedValueOnce respects the call order.
    findMany: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
  },
  // Win #4 — heal pass executes accumulated update ops in one $transaction.
  // Mock implementation eagerly resolves all the ops so assertions on
  // repoChangeEvent.update still fire.
  $transaction: vi.fn().mockImplementation((ops: Array<Promise<unknown>>) => Promise.all(ops)),
  // S1.5 — affectedPagesForCommit walks File → DocCodeRef → page id.
  // Default: empty results (no file→doc linkage), so the new
  // COMPUTE_FRESHNESS enqueue branch stays dormant in baseline tests.
  // Specific tests override to exercise the new branch.
  file: { findMany: vi.fn().mockResolvedValue([]) },
  docCodeRef: { findMany: vi.fn().mockResolvedValue([]) },
}));

vi.mock("@prisma/client", () => ({
  PrismaClient: vi.fn(() => mockPrisma),
}));

const mockListCommits = vi.hoisted(() => vi.fn());
const mockGetCommitDetail = vi.hoisted(() => vi.fn());
vi.mock("../../integrations/github.client.js", () => ({
  listCommits: mockListCommits,
  getCommitDetail: mockGetCommitDetail,
}));

const mockQueueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "queued-1" }));
vi.mock("bullmq", () => ({
  Queue: vi.fn(() => ({ add: mockQueueAdd, close: vi.fn() })),
}));

vi.mock("../../config.js", () => ({
  config: { REDIS_HOST: "localhost", REDIS_PORT: 6379 },
}));

import { backfillRepoChangeEvents } from "../../jobs/backfillRepoChangeEvents.js";

const REPO = {
  id: "repo-1",
  name: "api-service",
  fullName: "acme/api-service",
  defaultBranch: "main",
  orgId: "org-1",
};

function commit(sha: string, dateIso: string, parents: string[] = [], login = "alice") {
  return {
    sha,
    commit: { author: { name: "Alice", email: "alice@example.com", date: dateIso }, message: "wip" },
    author: { login },
    parents: parents.map((p) => ({ sha: p })),
  };
}

function detail(sha: string, files: Array<{ filename: string; status: string }>) {
  return {
    sha,
    parents: [],
    files: files as Array<{
      filename: string;
      status:
        | "added" | "removed" | "modified" | "renamed"
        | "copied" | "changed" | "unchanged" | "type_changed";
    }>,
  };
}

describe("backfillRepoChangeEvents (P1.2d)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.repoChangeEvent.findFirst.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.findUnique.mockResolvedValue(null);
    mockPrisma.repoChangeEvent.create.mockImplementation(
      ({ data }: { data: { commitSha: string } }) =>
        Promise.resolve({ id: `evt-${data.commitSha}` }),
    );
  });

  it("happy path — walks commits, creates events with source=backfill, enqueues classifyChange", async () => {
    mockListCommits.mockResolvedValue([
      commit("c1", "2026-04-29T00:00:00Z", ["c0"]),
      commit("c2", "2026-04-30T00:00:00Z", ["c1"]),
    ]);
    mockGetCommitDetail.mockImplementation((_t, _o, _r, sha: string) =>
      Promise.resolve(detail(sha, [{ filename: "src/x.ts", status: "modified" }])),
    );

    const result = await backfillRepoChangeEvents("ghs_token", REPO);

    expect(result).toEqual({ inserted: 2, alreadyPresent: 0, enriched: 0, classifyEnqueued: 2, walked: 2, freshnessEnqueued: 0 });

    const created = mockPrisma.repoChangeEvent.create.mock.calls.map((c) => c[0].data);
    expect(created).toHaveLength(2);
    expect(created[0]).toMatchObject({
      orgId: "org-1",
      repoId: "repo-1",
      commitSha: "c1",
      ref: "refs/heads/main",
      parentSha: "c0",
      authorLogin: "alice",
      source: "backfill",
      prNumber: null,
    });
    expect(created[0].authoredAt).toBeInstanceOf(Date);

    const classifyEnqueues = mockQueueAdd.mock.calls.filter((c) => c[0] === "classify-change");
    expect(classifyEnqueues).toHaveLength(2);
    expect(classifyEnqueues[0]![1]).toMatchObject({
      orgId: "org-1",
      eventId: "evt-c1",
      paths: [{ path: "src/x.ts", changeKind: "modified" }],
    });
  });

  it("idempotent — commits already in event log are skipped (alreadyPresent counted)", async () => {
    mockListCommits.mockResolvedValue([
      commit("c1", "2026-04-29T00:00:00Z"),
      commit("c2", "2026-04-30T00:00:00Z"),
    ]);
    // Win #4: existing rows now come from a single upfront findMany.
    // c1 already exists with the same author info → no heal needed (alreadyPresent).
    // c2 is new → goes through getCommitDetail + create.
    mockPrisma.repoChangeEvent.findMany.mockResolvedValueOnce([
      { id: "old-evt", commitSha: "c1", authorLogin: "alice", authorName: "Alice" },
    ]);
    mockGetCommitDetail.mockResolvedValue(detail("c2", []));

    const result = await backfillRepoChangeEvents("ghs_token", REPO);

    expect(result.inserted).toBe(1);
    expect(result.alreadyPresent).toBe(1);
    expect(result.enriched).toBe(0);
    expect(mockPrisma.repoChangeEvent.update).not.toHaveBeenCalled();
    // No $transaction call when there's nothing to heal.
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockGetCommitDetail).toHaveBeenCalledTimes(1); // only for c2 — c1's detail not fetched
    expect(mockGetCommitDetail).toHaveBeenCalledWith(expect.anything(), "acme", "api-service", "c2");
  });

  it("enriches existing rows whose authorName/authorLogin predate authorName capture", async () => {
    mockListCommits.mockResolvedValue([commit("c1", "2026-04-29T00:00:00Z", [], "alice")]);
    // Existing row was ingested before authorName capture — both fields null.
    mockPrisma.repoChangeEvent.findMany.mockResolvedValueOnce([
      { id: "old-evt", commitSha: "c1", authorLogin: null, authorName: null },
    ]);

    const result = await backfillRepoChangeEvents("ghs_token", REPO);

    expect(result.enriched).toBe(1);
    expect(result.alreadyPresent).toBe(0);
    expect(result.inserted).toBe(0);
    // No extra detail API call: listCommits already carries the author data.
    expect(mockGetCommitDetail).not.toHaveBeenCalled();
    // Win #4: heal goes through a single $transaction wrapping the update ops.
    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(mockPrisma.repoChangeEvent.update).toHaveBeenCalledWith({
      where: { id: "old-evt" },
      data: { authorName: "Alice", authorLogin: "alice" },
    });
  });

  it("never overwrites a non-null existing authorLogin when listCommits returns null", async () => {
    // Simulate the realistic case: webhook captured login=ozinkovskyi, but the
    // REST API can't resolve the email → commit.author.login is null. The heal
    // path must keep the webhook-resolved login intact.
    mockListCommits.mockResolvedValue([
      {
        sha: "c1",
        parents: [{ sha: "c0" }],
        commit: { author: { name: "ozinkovskyi", email: "o@example.com", date: "2026-04-29T00:00:00Z" }, message: "x" },
        author: null,
      },
    ]);
    mockPrisma.repoChangeEvent.findMany.mockResolvedValueOnce([
      {
        id: "old-evt",
        commitSha: "c1",
        authorLogin: "ozinkovskyi", // resolved by webhook earlier
        authorName: null,            // not captured at the time
      },
    ]);

    const result = await backfillRepoChangeEvents("ghs_token", REPO);

    expect(result.enriched).toBe(1);
    expect(mockPrisma.repoChangeEvent.update).toHaveBeenCalledWith({
      where: { id: "old-evt" },
      data: { authorName: "ozinkovskyi", authorLogin: "ozinkovskyi" },
    });
  });

  // ─── GitHub-sync speedup #4: bulk-dedup vs per-row findUnique ─────────
  it("Win #4 — bulk-loads existing SHAs in one findMany (not N findUnique) with commitSha:in clause", async () => {
    mockListCommits.mockResolvedValue([
      commit("c1", "2026-04-29T00:00:00Z"),
      commit("c2", "2026-04-30T00:00:00Z"),
      commit("c3", "2026-05-01T00:00:00Z"),
    ]);
    // All three commits are new → no heal needed but findMany still fires.
    mockGetCommitDetail.mockImplementation((_t, _o, _r, sha: string) =>
      Promise.resolve(detail(sha, [])),
    );

    await backfillRepoChangeEvents("ghs_token", REPO);

    // No per-row findUnique call from the bulk path (used to be 3).
    expect(mockPrisma.repoChangeEvent.findUnique).not.toHaveBeenCalled();
    // First findMany call is the bulk-dedup with all three SHAs.
    const firstFindMany = mockPrisma.repoChangeEvent.findMany.mock.calls[0]![0];
    expect(firstFindMany.where).toMatchObject({
      orgId: "org-1",
      repoId: "repo-1",
      commitSha: { in: ["c1", "c2", "c3"] },
    });
  });

  // ─── GitHub-sync speedup #5: parallel-fetch getCommitDetail ────────────
  //
  // The naive sequential `for (commit of commits) { await getCommitDetail(…) }`
  // would take N × ~150ms wall-time. Post-fix the fetch runs in batches of
  // CONCURRENCY=5, so 20 commits should finish in ~ceil(20/5) × delay ≈ 4
  // delay-windows, not 20.
  it("Win #5 — getCommitDetail runs in parallel batches (wall-time scales by ceil(N/5))", async () => {
    const DELAY_MS = 50;
    const N = 20;
    // Generate 20 distinct commit SHAs.
    const fakeCommits = Array.from({ length: N }, (_, i) =>
      commit(`sha-${i}`, `2026-05-0${(i % 9) + 1}T00:00:00Z`),
    );
    mockListCommits.mockResolvedValue(fakeCommits);
    // Each getCommitDetail call sleeps DELAY_MS before resolving.
    mockGetCommitDetail.mockImplementation(
      (_t, _o, _r, sha: string) =>
        new Promise((resolve) =>
          setTimeout(() => resolve(detail(sha, [])), DELAY_MS),
        ),
    );

    const start = Date.now();
    await backfillRepoChangeEvents("ghs_token", REPO);
    const elapsed = Date.now() - start;

    // Sequential would be N × DELAY_MS = 1000ms; parallel-with-concurrency-5
    // is ceil(20/5) × DELAY_MS = 200ms. Allow generous slack for CI noise but
    // assert we're closer to parallel than sequential — half-way is plenty.
    const sequentialBaseline = N * DELAY_MS;
    expect(elapsed).toBeLessThan(sequentialBaseline / 2);
    expect(mockGetCommitDetail).toHaveBeenCalledTimes(N);
  });

  it("maps every GitHub commit-detail status onto a ChangePathKind (or skips unchanged)", async () => {
    mockListCommits.mockResolvedValue([commit("c1", "2026-04-29T00:00:00Z")]);
    mockGetCommitDetail.mockResolvedValue(
      detail("c1", [
        { filename: "a.ts", status: "added" },
        { filename: "b.ts", status: "removed" },
        { filename: "c.ts", status: "modified" },
        { filename: "d.ts", status: "renamed" },
        { filename: "e.ts", status: "copied" },
        { filename: "f.ts", status: "changed" },
        { filename: "g.ts", status: "type_changed" },
        { filename: "h.ts", status: "unchanged" },     // → skipped
      ]),
    );

    await backfillRepoChangeEvents("ghs_token", REPO);

    const classifyPayload = mockQueueAdd.mock.calls.find((c) => c[0] === "classify-change")![1] as {
      paths: Array<{ path: string; changeKind: string }>;
    };
    expect(classifyPayload.paths).toEqual([
      { path: "a.ts", changeKind: "added" },
      { path: "b.ts", changeKind: "removed" },
      { path: "c.ts", changeKind: "modified" },
      { path: "d.ts", changeKind: "renamed" },
      { path: "e.ts", changeKind: "added" },     // copied → added
      { path: "f.ts", changeKind: "modified" },  // changed → modified
      { path: "g.ts", changeKind: "modified" },  // type_changed → modified
      // unchanged dropped
    ]);
  });

  it("skips commits with unparseable timestamps (no event created, no classify)", async () => {
    mockListCommits.mockResolvedValue([commit("c1", "not-a-date")]);

    const result = await backfillRepoChangeEvents("ghs_token", REPO);

    expect(result.inserted).toBe(0);
    expect(mockPrisma.repoChangeEvent.create).not.toHaveBeenCalled();
    expect(mockGetCommitDetail).not.toHaveBeenCalled();
  });

  it("does NOT enqueue classifyChange when commit detail has no file changes", async () => {
    mockListCommits.mockResolvedValue([commit("c1", "2026-04-29T00:00:00Z")]);
    mockGetCommitDetail.mockResolvedValue(detail("c1", [])); // no files

    const result = await backfillRepoChangeEvents("ghs_token", REPO);

    expect(result.inserted).toBe(1);
    expect(result.classifyEnqueued).toBe(0);
    expect(mockQueueAdd.mock.calls.filter((c) => c[0] === "classify-change")).toHaveLength(0);
  });

  it("getCommitDetail failure is non-fatal — skips that commit, continues with next", async () => {
    mockListCommits.mockResolvedValue([
      commit("c1", "2026-04-29T00:00:00Z"),
      commit("c2", "2026-04-30T00:00:00Z"),
    ]);
    mockGetCommitDetail
      .mockRejectedValueOnce(new Error("404 not found"))     // c1 fails
      .mockResolvedValueOnce(detail("c2", [{ filename: "x", status: "added" }]));

    const result = await backfillRepoChangeEvents("ghs_token", REPO);

    expect(result.inserted).toBe(1);
    expect(result.walked).toBe(2);
    const created = mockPrisma.repoChangeEvent.create.mock.calls.map((c) => c[0].data.commitSha);
    expect(created).toEqual(["c2"]);
  });

  it("uses last RepoChangeEvent.authoredAt as `since` (vs the 30-day window default)", async () => {
    const latest = new Date("2026-04-20T00:00:00Z");
    mockPrisma.repoChangeEvent.findFirst.mockResolvedValue({ authoredAt: latest });
    mockListCommits.mockResolvedValue([]);

    await backfillRepoChangeEvents("ghs_token", REPO);

    expect(mockListCommits).toHaveBeenCalledWith(
      "ghs_token",
      "acme",
      "api-service",
      expect.objectContaining({
        since: latest.toISOString(),
        sha: "main",
      }),
    );
  });

  it("uses 30-day window as `since` when there are no prior events", async () => {
    mockPrisma.repoChangeEvent.findFirst.mockResolvedValue(null);
    mockListCommits.mockResolvedValue([]);

    const before = Date.now();
    await backfillRepoChangeEvents("ghs_token", REPO);
    const after = Date.now();

    const callArgs = mockListCommits.mock.calls[0]![3] as { since: string };
    const sinceMs = new Date(callArgs.since).getTime();
    const expectedFloorBefore = before - 30 * 24 * 60 * 60 * 1000;
    const expectedFloorAfter = after - 30 * 24 * 60 * 60 * 1000;
    expect(sinceMs).toBeGreaterThanOrEqual(expectedFloorBefore - 1000);
    expect(sinceMs).toBeLessThanOrEqual(expectedFloorAfter + 1000);
  });

  it("returns zeros when listCommits returns empty array", async () => {
    mockListCommits.mockResolvedValue([]);

    const result = await backfillRepoChangeEvents("ghs_token", REPO);

    expect(result).toEqual({ inserted: 0, alreadyPresent: 0, enriched: 0, classifyEnqueued: 0, walked: 0, freshnessEnqueued: 0 });
    expect(mockGetCommitDetail).not.toHaveBeenCalled();
    expect(mockPrisma.repoChangeEvent.create).not.toHaveBeenCalled();
  });

  it("preserves null parentSha when commit has no parents (initial commit)", async () => {
    mockListCommits.mockResolvedValue([commit("c-init", "2026-04-29T00:00:00Z", [])]);
    mockGetCommitDetail.mockResolvedValue(detail("c-init", [{ filename: "README.md", status: "added" }]));

    await backfillRepoChangeEvents("ghs_token", REPO);

    const data = mockPrisma.repoChangeEvent.create.mock.calls[0]![0].data;
    expect(data.parentSha).toBeNull();
  });

  it("preserves null authorLogin when commit author isn't linked to a GitHub account", async () => {
    mockListCommits.mockResolvedValue([{
      ...commit("c1", "2026-04-29T00:00:00Z"),
      author: null,
    }]);
    mockGetCommitDetail.mockResolvedValue(detail("c1", []));

    await backfillRepoChangeEvents("ghs_token", REPO);

    const data = mockPrisma.repoChangeEvent.create.mock.calls[0]![0].data;
    expect(data.authorLogin).toBeNull();
  });

  // P2.2 (2026-05-14) — backfill must pass detail.files into
  // parseCommitKind so a non-conventional message still gets the
  // filesChanged-heuristic kind. The route-boundary test in
  // github.routes.test.ts covers the push-webhook caller; this one
  // covers the backfill caller. Both call sites must wire filesChanged
  // — a missed one would silently regress the heuristic for the
  // backfill path.
  it("infers commitKind from detail.files when message is non-conventional (P2.2)", async () => {
    // commit() helper defaults message to "wip" → not conventional.
    mockListCommits.mockResolvedValue([commit("c1", "2026-04-29T00:00:00Z")]);
    mockGetCommitDetail.mockResolvedValue(
      detail("c1", [
        { filename: "README.md", status: "modified" },
        { filename: "docs/intro.md", status: "added" },
      ]),
    );

    await backfillRepoChangeEvents("ghs_token", REPO);

    const data = mockPrisma.repoChangeEvent.create.mock.calls[0]![0].data;
    expect(data.commitKind).toBe("docs");
  });

  it("leaves commitKind=null on backfill when files are mixed (no single category)", async () => {
    mockListCommits.mockResolvedValue([commit("c1", "2026-04-29T00:00:00Z")]);
    mockGetCommitDetail.mockResolvedValue(
      detail("c1", [
        { filename: "README.md", status: "modified" },
        { filename: "src/handler.ts", status: "modified" },
      ]),
    );

    await backfillRepoChangeEvents("ghs_token", REPO);

    const data = mockPrisma.repoChangeEvent.create.mock.calls[0]![0].data;
    expect(data.commitKind).toBeNull();
  });

  it("onProgress: called with monotonically increasing fractions, last call = 1.0", async () => {
    // 20 commits → throttled every 5% step → expect ~5-6 onProgress calls.
    const dates = Array.from({ length: 20 }, (_, i) =>
      new Date(2026, 3, 10 + i, 0, 0, 0).toISOString(),
    );
    mockListCommits.mockResolvedValue(dates.map((d, i) => commit(`c${i}`, d)));
    mockGetCommitDetail.mockImplementation((_t, _o, _r, sha: string) =>
      Promise.resolve(detail(sha, [{ filename: "f", status: "modified" }])),
    );

    const seen: number[] = [];
    await backfillRepoChangeEvents("ghs_token", REPO, {
      onProgress: async (f) => { seen.push(f); },
    });

    expect(seen.length).toBeGreaterThan(0);
    // Monotonically non-decreasing
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]!);
    }
    // Last value must be 1.0 (final commit always reported)
    expect(seen[seen.length - 1]).toBe(1);
    // Throttling: should be < 20 calls (one per commit would be wasteful)
    expect(seen.length).toBeLessThan(20);
  });

  it("onProgress: ticks even for skipped commits (so spinner doesn't stall)", async () => {
    mockListCommits.mockResolvedValue([
      commit("c0", "2026-04-29T00:00:00Z"),       // ok
      commit("c1", "not-a-date"),                  // skipped (bad ts)
      commit("c2", "2026-04-30T00:00:00Z"),       // ok — but we'll mark already-present
    ]);
    // c0 fresh, c2 already present (with matching author info so heal is no-op)
    mockPrisma.repoChangeEvent.findUnique
      .mockImplementationOnce(() => Promise.resolve(null))                                                   // c0
      .mockImplementationOnce(() => Promise.resolve({ id: "old", authorLogin: "alice", authorName: "Alice" })); // c2 (c1 skipped before this)
    mockGetCommitDetail.mockResolvedValue(detail("c0", []));

    const seen: number[] = [];
    await backfillRepoChangeEvents("ghs_token", REPO, {
      onProgress: async (f) => { seen.push(f); },
    });

    // The throttle still fires for the LAST iteration regardless of why
    // it was skipped; we want the spinner to reach 100% on completion.
    expect(seen[seen.length - 1]).toBe(1);
  });

  it("onProgress: failure inside callback doesn't break backfill", async () => {
    mockListCommits.mockResolvedValue([commit("c1", "2026-04-29T00:00:00Z")]);
    mockGetCommitDetail.mockResolvedValue(detail("c1", [{ filename: "f", status: "added" }]));

    const result = await backfillRepoChangeEvents("ghs_token", REPO, {
      onProgress: async () => { throw new Error("DB unavailable"); },
    });

    // Backfill still completed cleanly
    expect(result.inserted).toBe(1);
    expect(result.classifyEnqueued).toBe(1);
  });

  // S1.1 — backfill must populate commitHeadline + commitKind from the
  // listCommits payload. The body is never persisted; only the trimmed
  // first line up to 200 chars.
  it("persists commitHeadline + commitKind from listCommits message (S1.1)", async () => {
    const c1 = commit("c1", "2026-04-29T00:00:00Z");
    c1.commit.message = "fix: handle empty array\n\nMore detail in the body that must be dropped";
    const c2 = commit("c2", "2026-04-30T00:00:00Z");
    c2.commit.message = ""; // empty message → null headline
    const c3 = commit("c3", "2026-05-01T00:00:00Z");
    c3.commit.message = "x".repeat(250); // long single line → truncated to 200
    mockListCommits.mockResolvedValue([c1, c2, c3]);
    mockGetCommitDetail.mockImplementation((_t, _o, _r, sha: string) =>
      Promise.resolve(detail(sha, [{ filename: "src/x.ts", status: "modified" }])),
    );

    await backfillRepoChangeEvents("ghs_token", REPO);

    const created = mockPrisma.repoChangeEvent.create.mock.calls.map((c) => c[0].data);
    expect(
      created.map((d) => ({
        sha: d.commitSha,
        headline: d.commitHeadline,
        kind: d.commitKind,
      })),
    ).toEqual([
      { sha: "c1", headline: "fix: handle empty array", kind: "fix" },
      { sha: "c2", headline: null, kind: null },
      { sha: "c3", headline: "x".repeat(200), kind: null },
    ]);
  });

  // S1.5 — Refresh-button + nightly-cron ingest path triggers targeted
  // COMPUTE_FRESHNESS for the union of pages whose linked code just
  // changed. Without this, the dashboard's freshness state never
  // moved off "stale" on a code-only change in dev (webhooks can't
  // reach localhost).
  describe("S1.5 — targeted freshness recompute", () => {
    it("enqueues ONE COMPUTE_FRESHNESS for the union of pages across all newly-inserted commits", async () => {
      mockListCommits.mockResolvedValue([
        commit("c1", "2026-04-29T00:00:00Z"),
        commit("c2", "2026-04-30T00:00:00Z"),
      ]);
      mockGetCommitDetail
        .mockResolvedValueOnce(detail("c1", [{ filename: "src/router.go", status: "modified" }]))
        .mockResolvedValueOnce(detail("c2", [{ filename: "src/handler.go", status: "added" }]));
      // Two files in DB matching the changed paths.
      mockPrisma.file.findMany.mockResolvedValueOnce([{ id: "f1" }, { id: "f2" }]);
      // Both files reference the same page (deduplicated) + a second page.
      mockPrisma.docCodeRef.findMany.mockResolvedValueOnce([
        { pageId: "page-A" },
        { pageId: "page-A" },
        { pageId: "page-B" },
      ]);

      const result = await backfillRepoChangeEvents("ghs_token", REPO);

      expect(result.freshnessEnqueued).toBe(2);
      // EXACTLY one compute-freshness enqueue (per S1.3's dedup invariant).
      const freshnessCalls = mockQueueAdd.mock.calls.filter((c) => c[0] === "compute-freshness");
      expect(freshnessCalls).toHaveLength(1);
      expect(freshnessCalls[0]![1]).toEqual({
        orgId: "org-1",
        pageIds: expect.arrayContaining(["page-A", "page-B"]),
        parentRequestId: null,
      });
    });

    it("does NOT enqueue COMPUTE_FRESHNESS when no changed paths link to docs", async () => {
      // Default mocks: file.findMany / docCodeRef.findMany return [].
      mockListCommits.mockResolvedValue([commit("c1", "2026-04-29T00:00:00Z")]);
      mockGetCommitDetail.mockResolvedValue(
        detail("c1", [{ filename: "unrelated/file.md", status: "modified" }]),
      );

      const result = await backfillRepoChangeEvents("ghs_token", REPO);

      expect(result.freshnessEnqueued).toBe(0);
      expect(mockQueueAdd.mock.calls.find((c) => c[0] === "compute-freshness")).toBeUndefined();
    });

    it("excludes `removed` paths from the affected-pages lookup (a removed file can't reference a doc)", async () => {
      mockListCommits.mockResolvedValue([commit("c1", "2026-04-29T00:00:00Z")]);
      mockGetCommitDetail.mockResolvedValue(
        detail("c1", [
          { filename: "src/new.go", status: "added" },
          { filename: "src/old.go", status: "removed" },
          { filename: "src/changed.go", status: "modified" },
        ]),
      );
      mockPrisma.file.findMany.mockResolvedValueOnce([]);

      await backfillRepoChangeEvents("ghs_token", REPO);

      // The query that resolves File rows uses `path: { in: [...] }`.
      const fileCall = mockPrisma.file.findMany.mock.calls[0]![0];
      expect(fileCall.where.path.in).toEqual(expect.arrayContaining(["src/new.go", "src/changed.go"]));
      expect(fileCall.where.path.in).not.toContain("src/old.go");
    });
  });

  describe("legacy enrichment pass", () => {
    it("heals legacy null-author rows outside the `since` window via getCommitDetail", async () => {
      // Empty main walk — only the enrichment pass runs.
      mockListCommits.mockResolvedValue([]);
      mockPrisma.repoChangeEvent.findMany.mockResolvedValueOnce([
        { id: "legacy-1", commitSha: "old1", authorLogin: null },
      ]);
      mockGetCommitDetail.mockResolvedValueOnce({
        sha: "old1",
        parents: [],
        commit: { author: { name: "ozinkovskyi" } },
        author: null,
      });

      const result = await backfillRepoChangeEvents("ghs_token", REPO);

      expect(result.enriched).toBe(1);
      expect(mockPrisma.repoChangeEvent.update).toHaveBeenCalledWith({
        where: { id: "legacy-1" },
        data: { authorName: "ozinkovskyi", authorLogin: null },
      });
    });

    it("never overwrites a non-null existing authorLogin", async () => {
      mockListCommits.mockResolvedValue([]);
      mockPrisma.repoChangeEvent.findMany.mockResolvedValueOnce([
        { id: "legacy-keep-login", commitSha: "s1", authorLogin: "ozinkovskyi" },
      ]);
      mockGetCommitDetail.mockResolvedValueOnce({
        sha: "s1",
        parents: [],
        commit: { author: { name: "ozinkovskyi" } },
        // REST API can't resolve the email → null login. Webhook-resolved
        // login on the existing row must win.
        author: null,
      });

      await backfillRepoChangeEvents("ghs_token", REPO);

      expect(mockPrisma.repoChangeEvent.update).toHaveBeenCalledWith({
        where: { id: "legacy-keep-login" },
        data: { authorName: "ozinkovskyi", authorLogin: "ozinkovskyi" },
      });
    });

    it("respects the per-run cap (50) and queries count() to surface remaining work", async () => {
      mockListCommits.mockResolvedValue([]);
      const oversized = Array.from({ length: 50 }, (_, i) => ({
        id: `legacy-${i}`,
        commitSha: `sha-${i}`,
        authorLogin: null,
      }));
      mockPrisma.repoChangeEvent.findMany.mockResolvedValueOnce(oversized);
      mockPrisma.repoChangeEvent.count.mockResolvedValueOnce(75); // 25 more remain after this run
      mockGetCommitDetail.mockResolvedValue({
        sha: "x",
        parents: [],
        commit: { author: { name: "ozinkovskyi" } },
        author: null,
      });

      const result = await backfillRepoChangeEvents("ghs_token", REPO);

      expect(result.enriched).toBe(50);
      // count() only fires when the page is full (cap reached), to bound work.
      expect(mockPrisma.repoChangeEvent.count).toHaveBeenCalledTimes(1);
    });

    it("no-op when there are no legacy rows (does not call count or getCommitDetail)", async () => {
      mockListCommits.mockResolvedValue([]);
      // Default findMany already returns []; just exercise the path.

      const result = await backfillRepoChangeEvents("ghs_token", REPO);

      expect(result.enriched).toBe(0);
      expect(mockPrisma.repoChangeEvent.count).not.toHaveBeenCalled();
      expect(mockGetCommitDetail).not.toHaveBeenCalled();
      expect(mockPrisma.repoChangeEvent.update).not.toHaveBeenCalled();
    });
  });
});
