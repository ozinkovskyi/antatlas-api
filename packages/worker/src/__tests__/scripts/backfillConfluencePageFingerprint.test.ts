import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  backfillConfluencePageFingerprint,
  type BackfillPrisma,
} from "../../scripts/backfillConfluencePageFingerprint.js";

// P3.C.2 — backfill script tests.
//
// The script uses raw SQL ($queryRaw / $executeRaw) so the tests focus on
// query routing rather than ORM shape: we mock the two methods, capture
// the calls, and verify behaviour for the three operationally-relevant
// states the script must handle:
//   • The `content` column is already gone (engine_redesign DB or a
//     production environment that's already migrated past P2.1) → no-op.
//   • The column is present and there are rows to backfill → loop until
//     the matching set is exhausted, persist fingerprints in batches.
//   • The column is present but no rows match → exit cleanly with 0 counts.

interface ContentRow {
  id: string;
  content: string;
}

function makePrisma(opts: {
  contentColumnPresent: boolean;
  // Sequence of batches the WHERE clause sees. Each call to $queryRaw
  // (after the probe) consumes the next batch from this list. After the
  // list is exhausted, returns []. Mirrors the "matching set shrinks
  // every iteration" property the real DB has, just with explicit
  // batches.
  batches?: ContentRow[][];
}): BackfillPrisma & {
  queryCalls: Array<{ strings: TemplateStringsArray; values: unknown[] }>;
  executeCalls: Array<{ strings: TemplateStringsArray; values: unknown[] }>;
} {
  const queryCalls: Array<{ strings: TemplateStringsArray; values: unknown[] }> = [];
  const executeCalls: Array<{ strings: TemplateStringsArray; values: unknown[] }> = [];
  const batchQueue = [...(opts.batches ?? [])];
  let probeCalls = 0;

  const queryRaw = vi.fn(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      queryCalls.push({ strings, values });
      const text = strings.join("");
      // The probe query is the only one mentioning information_schema —
      // route on that string rather than call ordinality so the test
      // mock doesn't get fragile to query reordering.
      if (text.includes("information_schema")) {
        probeCalls++;
        return Promise.resolve(opts.contentColumnPresent ? [{ column_name: "content" }] : []);
      }
      // Otherwise: the next batch.
      const batch = batchQueue.shift() ?? [];
      return Promise.resolve(batch);
    },
  ) as unknown as BackfillPrisma["$queryRaw"];

  const executeRaw = vi.fn(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      executeCalls.push({ strings, values });
      return Promise.resolve(1);
    },
  ) as unknown as BackfillPrisma["$executeRaw"];

  return Object.assign(
    {
      $queryRaw: queryRaw,
      $executeRaw: executeRaw,
    },
    { queryCalls, executeCalls, get probeCalls() { return probeCalls; } },
  );
}

describe("backfillConfluencePageFingerprint (P3.C.2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("no-ops when the content column is absent (script is safe to run on engine_redesign DB or any post-migration env)", async () => {
    const prisma = makePrisma({ contentColumnPresent: false });

    const result = await backfillConfluencePageFingerprint(prisma);

    expect(result).toEqual({
      contentColumnPresent: false,
      rowsScanned: 0,
      rowsBackfilled: 0,
    });
    // Only the probe query ran; no SELECT against confluence_pages, no UPDATE.
    expect(prisma.queryCalls).toHaveLength(1);
    expect(prisma.executeCalls).toHaveLength(0);
    expect(prisma.queryCalls[0]!.strings.join("")).toContain("information_schema");
  });

  it("returns zero counts when the column exists but no rows match (scanned set is empty)", async () => {
    const prisma = makePrisma({ contentColumnPresent: true, batches: [[]] });

    const result = await backfillConfluencePageFingerprint(prisma);

    expect(result).toEqual({
      contentColumnPresent: true,
      rowsScanned: 0,
      rowsBackfilled: 0,
    });
    expect(prisma.executeCalls).toHaveLength(0);
  });

  it("backfills every row across multiple batches; loop stops when the matching set is exhausted", async () => {
    const prisma = makePrisma({
      contentColumnPresent: true,
      batches: [
        [
          { id: "p-1", content: "<h1>Intro</h1>" },
          { id: "p-2", content: "<h2>Setup</h2>" },
        ],
        [{ id: "p-3", content: "<a href=\"https://x.com\">link</a>" }],
        [], // exhaustion
      ],
    });

    const result = await backfillConfluencePageFingerprint(prisma);

    expect(result.contentColumnPresent).toBe(true);
    expect(result.rowsScanned).toBe(3);
    expect(result.rowsBackfilled).toBe(3);
    // One UPDATE per row.
    expect(prisma.executeCalls).toHaveLength(3);
    // Each UPDATE binds the row id and a fingerprint JSON string.
    for (const call of prisma.executeCalls) {
      expect(call.values.length).toBe(2);
      const fpJson = call.values[0] as string;
      const id = call.values[1] as string;
      expect(typeof fpJson).toBe("string");
      const parsed = JSON.parse(fpJson) as { version: number; headings: unknown[] };
      expect(parsed.version).toBe(1);
      expect(Array.isArray(parsed.headings)).toBe(true);
      expect(["p-1", "p-2", "p-3"]).toContain(id);
    }
  });

  it("computes a non-empty fingerprint for storage-format HTML content (verifies the shared extractor is wired up)", async () => {
    const html = `<h1>Title</h1><p>x</p><a href="https://example.com">e</a>`;
    const prisma = makePrisma({
      contentColumnPresent: true,
      batches: [[{ id: "p-1", content: html }], []],
    });

    await backfillConfluencePageFingerprint(prisma);

    const fpJson = prisma.executeCalls[0]!.values[0] as string;
    const fp = JSON.parse(fpJson) as {
      headings: string[];
      linkUrls: string[];
      contentLength: number;
    };
    expect(fp.headings).toContain("Title");
    expect(fp.linkUrls).toContain("https://example.com");
    expect(fp.contentLength).toBe(Buffer.byteLength(html, "utf8"));
  });

  it("handles malformed/empty content gracefully (no throw — extractor returns the empty fingerprint)", async () => {
    const prisma = makePrisma({
      contentColumnPresent: true,
      batches: [[{ id: "p-junk", content: "<<<not really html" }], []],
    });

    const result = await backfillConfluencePageFingerprint(prisma);

    expect(result.rowsBackfilled).toBe(1);
    expect(prisma.executeCalls).toHaveLength(1);
    const fpJson = prisma.executeCalls[0]!.values[0] as string;
    const fp = JSON.parse(fpJson);
    expect(fp.version).toBe(1);
  });

  it("propagates a $executeRaw failure (script aborts; operator can re-run, idempotent picks up where it left off)", async () => {
    const prisma = makePrisma({
      contentColumnPresent: true,
      batches: [[{ id: "p-bad", content: "<h1>x</h1>" }], []],
    });
    // Force the first UPDATE to fail.
    (prisma.$executeRaw as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => Promise.reject(new Error("constraint violation")),
    );

    await expect(backfillConfluencePageFingerprint(prisma)).rejects.toThrow(
      "constraint violation",
    );
  });
});
