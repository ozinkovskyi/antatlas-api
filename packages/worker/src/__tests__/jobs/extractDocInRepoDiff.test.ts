import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  repository: { findUnique: vi.fn() },
  docInRepoChangeSignal: { upsert: vi.fn().mockResolvedValue({ id: "sig-1" }) },
  sourceFetchAudit: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
}));

vi.mock("@prisma/client", async () => {
  const actual = await vi.importActual<typeof import("@prisma/client")>("@prisma/client");
  return {
    ...actual,
    PrismaClient: vi.fn(() => mockPrisma),
  };
});

const mockGetInstallationToken = vi.hoisted(() => vi.fn().mockResolvedValue("ghs_token"));
const mockGetFileContent = vi.hoisted(() => vi.fn());
vi.mock("../../integrations/github.client.js", () => ({
  getInstallationToken: mockGetInstallationToken,
  getFileContent: mockGetFileContent,
}));

import { extractDocInRepoDiff } from "../../jobs/extractDocInRepoDiff.js";
import type { Job } from "bullmq";
import type { ExtractDocInRepoDiffPayload } from "@antatlas/shared";

const DOC_BEFORE = `
<h1>Onboarding</h1>
<h2>Step 1 — install</h2>
<a href="https://docs.example.com/setup">setup</a>
<pre><code>npm install</code></pre>
`;
const DOC_AFTER = `
<h1>Onboarding</h1>
<h2>Step 1 — install</h2>
<h2>Step 2 — configure</h2>
<a href="https://docs.example.com/setup">setup</a>
<a href="https://docs.example.com/config">config</a>
<pre><code>npm install</code></pre>
<pre><code>npm run setup</code></pre>
`;

function makeJob(data: ExtractDocInRepoDiffPayload): Job<ExtractDocInRepoDiffPayload> {
  return { id: "doc-diff-1", data } as unknown as Job<ExtractDocInRepoDiffPayload>;
}

const BASE: ExtractDocInRepoDiffPayload = {
  orgId: "org-1",
  repoId: "repo-1",
  eventId: "evt-1",
  filePath: "README.md",
  beforeSha: "before-sha",
  afterSha: "after-sha",
  changeKind: "modified",
};

const REPO = {
  id: "repo-1",
  name: "service",
  fullName: "acme/service",
  org: { githubConnection: { installationId: BigInt(999) } },
};

describe("extractDocInRepoDiff (P2.3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetInstallationToken.mockResolvedValue("ghs_token");
  });

  it("writes a DocInRepoChangeSignal capturing structural deltas (heading + link + code-block additions)", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(REPO);
    mockGetFileContent
      .mockResolvedValueOnce(DOC_AFTER)   // outer fetch (afterSha)
      .mockResolvedValueOnce(DOC_BEFORE); // inner fetch (beforeSha)

    const result = await extractDocInRepoDiff(makeJob(BASE));

    expect(result).toEqual({ signalsWritten: 1, skipped: false });
    expect(mockPrisma.docInRepoChangeSignal.upsert).toHaveBeenCalledTimes(1);
    const arg = mockPrisma.docInRepoChangeSignal.upsert.mock.calls[0]![0];
    expect(arg.where).toEqual({ eventId_filePath: { eventId: "evt-1", filePath: "README.md" } });
    expect(arg.create.changeKind).toBe("modified");
    expect(arg.create.headingsAdded).toEqual(["Step 2 — configure"]);
    expect(arg.create.headingsRemoved).toEqual([]);
    expect(arg.create.linksAdded).toEqual(["https://docs.example.com/config"]);
    expect(arg.create.linksRemoved).toEqual([]);
    expect(arg.create.codeBlocksAdded).toBe(1);
    expect(arg.create.codeBlocksRemoved).toBe(0);
  });

  it("treats a missing parent file as fully-added (added file in this commit)", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(REPO);
    mockGetFileContent
      .mockResolvedValueOnce(DOC_AFTER)
      .mockRejectedValueOnce(new Error("404"));

    await extractDocInRepoDiff(makeJob({ ...BASE, changeKind: "added" }));

    const arg = mockPrisma.docInRepoChangeSignal.upsert.mock.calls[0]![0];
    expect(arg.create.changeKind).toBe("added");
    // After-fingerprint headings all show up as additions
    expect(arg.create.headingsAdded.sort()).toEqual([
      "Onboarding",
      "Step 1 — install",
      "Step 2 — configure",
    ]);
  });

  it("skips writing a signal when the before/after fingerprints are structurally identical", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(REPO);
    mockGetFileContent
      .mockResolvedValueOnce(DOC_AFTER)
      .mockResolvedValueOnce(DOC_AFTER);

    const result = await extractDocInRepoDiff(makeJob(BASE));

    expect(result).toEqual({ signalsWritten: 0, skipped: false });
    expect(mockPrisma.docInRepoChangeSignal.upsert).not.toHaveBeenCalled();
  });

  it("removed-file event records the signal without fetching", async () => {
    const result = await extractDocInRepoDiff(
      makeJob({ ...BASE, changeKind: "removed", afterSha: "" }),
    );

    expect(result).toEqual({ signalsWritten: 1, skipped: false });
    expect(mockGetFileContent).not.toHaveBeenCalled();
    const arg = mockPrisma.docInRepoChangeSignal.upsert.mock.calls[0]![0];
    expect(arg.create.changeKind).toBe("removed");
    expect(arg.create.headingsAdded).toEqual([]);
    expect(arg.create.headingsRemoved).toEqual([]);
  });

  it("returns no-connection skip when the repo has no GitHub connection", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue({ ...REPO, org: { githubConnection: null } });

    const result = await extractDocInRepoDiff(makeJob(BASE));

    expect(result).toEqual({ signalsWritten: 0, skipped: "no-connection" });
    expect(mockGetFileContent).not.toHaveBeenCalled();
    expect(mockPrisma.docInRepoChangeSignal.upsert).not.toHaveBeenCalled();
  });

  it("trust gate: every fetch records a SourceFetchAudit row", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(REPO);
    mockGetFileContent
      .mockResolvedValueOnce(DOC_AFTER)
      .mockResolvedValueOnce(DOC_BEFORE);

    await extractDocInRepoDiff(makeJob(BASE));

    // Two fetches (after + before) → two audit rows
    expect(mockPrisma.sourceFetchAudit.create).toHaveBeenCalledTimes(2);
    const auditArgs = mockPrisma.sourceFetchAudit.create.mock.calls.map((c) => c[0].data);
    expect(auditArgs.every((d) => d.provider === "github")).toBe(true);
    expect(auditArgs.every((d) => d.retainedUntil === null)).toBe(true);
    expect(auditArgs.map((d) => d.resource).sort()).toEqual([
      "README.md@after-sha",
      "README.md@before-sha",
    ]);
  });

  // P3.D.2 — idempotency invariant.
  it("re-running the same job (same eventId + filePath) produces the same upsert (the @@unique constraint enables retry-safety)", async () => {
    mockPrisma.repository.findUnique.mockResolvedValue(REPO);
    mockGetFileContent
      .mockResolvedValueOnce(DOC_AFTER)
      .mockResolvedValueOnce(DOC_BEFORE)
      .mockResolvedValueOnce(DOC_AFTER)
      .mockResolvedValueOnce(DOC_BEFORE);

    // Run twice — BullMQ retry / scheduler restart could re-invoke this.
    await extractDocInRepoDiff(makeJob(BASE));
    await extractDocInRepoDiff(makeJob(BASE));

    expect(mockPrisma.docInRepoChangeSignal.upsert).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = mockPrisma.docInRepoChangeSignal.upsert.mock.calls.map((c) => c[0]);

    // The where clause is the unique constraint that makes retry safe.
    // If a future schema migration drops @@unique([eventId, filePath]),
    // this assertion fails and the engineer knows the retry-safety
    // invariant is gone before they ship.
    expect(firstCall.where).toEqual({ eventId_filePath: { eventId: "evt-1", filePath: "README.md" } });
    expect(secondCall.where).toEqual(firstCall.where);

    // Both runs produce the same delta — idempotency is meaningful only
    // when the work is deterministic against the same input pair.
    expect(secondCall.create).toEqual(firstCall.create);
    expect(secondCall.update).toEqual(firstCall.update);
  });
});
