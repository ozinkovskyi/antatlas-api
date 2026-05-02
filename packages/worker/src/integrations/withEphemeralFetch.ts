import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

export interface SourceFetchContext {
  orgId: string;
  jobId: string;
  jobName: string;
  provider: "github" | "confluence" | (string & {});
  resource: string;
}

type FetchableContent = string | Buffer | null | undefined;

/**
 * Single audited gateway for raw customer-content reads.
 *
 * Trust invariant (P1.5b): every read of customer source content
 * (file body, page body, spec, CODEOWNERS) must go through this
 * function. The CI guard rejects direct calls to getFileContent /
 * getPageContent outside this wrapper.
 *
 * Lifecycle:
 *   1. Run fetcher → raw content.
 *   2. Run processor on raw → result.
 *   3. Drop the local reference to raw (function frame exits).
 *   4. Write a SourceFetchAudit row recording bytes, duration, result.
 *   5. Return processor's result. Raw content does not survive.
 */
export async function withEphemeralFetch<TContent extends FetchableContent, TResult>(
  ctx: SourceFetchContext,
  fetcher: () => Promise<TContent>,
  processor: (content: TContent) => Promise<TResult> | TResult,
): Promise<TResult> {
  const start = Date.now();
  let bytes = 0;
  let result: "ok" | "empty" | "error" = "error";
  let errorMessage: string | null = null;
  let fetchSucceeded = false;

  try {
    const content = await fetcher();
    fetchSucceeded = true;
    bytes = byteLengthOf(content);
    result = bytes === 0 ? "empty" : "ok";
    return await Promise.resolve(processor(content));
  } catch (err) {
    if (!fetchSucceeded) {
      result = "error";
    } else {
      result = "error";
    }
    errorMessage = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    try {
      await prisma.sourceFetchAudit.create({
        data: {
          orgId: ctx.orgId,
          jobId: ctx.jobId,
          jobName: ctx.jobName,
          provider: ctx.provider,
          resource: ctx.resource,
          bytes,
          durationMs: Date.now() - start,
          result,
          errorMessage,
          retainedUntil: null,
        },
      });
    } catch {
      // Audit-write failure must not mask the original outcome.
    }
  }
}

function byteLengthOf(c: FetchableContent): number {
  if (c == null) return 0;
  if (typeof c === "string") return Buffer.byteLength(c, "utf8");
  return c.byteLength;
}
