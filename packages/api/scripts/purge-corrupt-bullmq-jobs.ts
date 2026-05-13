// J2 — operator script: scan every BullMQ queue, find job hashes whose
// JSON fields can't be parsed, remove them by raw Redis ops.
//
// T3 rewrite: the original implementation called `queue.getJobs(...)`
// which internally hydrates each job via `Job.fromJSON` — and that throws
// on the corrupt payload, so the whole scan aborted before reaching the
// per-job try/catch. Replaced with a SCAN + HGET + JSON.parse path that
// bypasses BullMQ entirely. Deletes via raw DEL + LREM/ZREM/SREM against
// the canonical BullMQ state keys (lifted from
// node_modules/.pnpm/bullmq@5.71.1/.../scripts/includes/removeJobFromAnyState.lua).
//
// Trust note: operator-run only. Never wired into the scheduler. Prints
// every job id it removes so the action is auditable from stdout. When
// `--dry-run` is NOT passed and corrupt jobs are found, a stderr warning
// fires so a hurried operator doesn't accidentally nuke jobs they meant
// to inspect.

import IORedis, { type Redis } from "ioredis";
import { QUEUES } from "@antatlas/shared";
import { config } from "../src/config.js";

const QUEUE_NAMES = Object.values(QUEUES) as string[];

// BullMQ state keys per queue. Lifted from the canonical Lua include
// `removeJobFromAnyState.lua` so the deletion path matches the engine.
const LIST_STATES = ["wait", "active", "paused"] as const;
const ZSET_STATES = [
  "delayed",
  "prioritized",
  "failed",
  "completed",
  "waiting-children",
] as const;
const SET_STATES = ["stalled"] as const;

// Fields BullMQ stores as JSON-encoded strings inside the job hash. Each
// is JSON.parse'd at job-load time, so corruption in ANY of them blocks
// the whole queue.
export const JSON_FIELDS = ["data", "opts", "returnvalue"] as const;
export type JsonField = (typeof JSON_FIELDS)[number] | "all";

// ─── Pure helpers (exported for unit tests) ─────────────────────────────

/** Reserved suffixes BullMQ uses for per-queue metadata — these are NOT
 *  per-job hashes and must be skipped during the corrupt-scan. */
export const RESERVED_QUEUE_SUFFIXES: ReadonlySet<string> = new Set([
  "wait",
  "active",
  "paused",
  "delayed",
  "prioritized",
  "failed",
  "completed",
  "waiting-children",
  "stalled",
  "meta",
  "id",
  "events",
  "marker",
  "pc",
  "lag",
  "stalled-check",
  "repeat", // the ZSET of repeatable-job configs; the per-instance
            // hashes live at `repeat:<name>:<ts>` and ARE jobs we want
            // to scan.
  "delay-resumer",
]);

/** Parse a BullMQ Redis key like `bull:<queue>:<jobId>` into its parts.
 *  Returns null for non-job keys (metadata, state lists, etc.). The
 *  jobId portion is intentionally permissive: numeric (`120`),
 *  repeat-key (`repeat:nightly-sync:1778720400000`), or user-provided.
 *
 *  Pure / deterministic. Exported for unit tests. */
export function parseJobKey(key: string): { queue: string; jobId: string } | null {
  if (!key.startsWith("bull:")) return null;
  const rest = key.slice("bull:".length);
  const colon = rest.indexOf(":");
  if (colon < 0) return null;
  const queue = rest.slice(0, colon);
  const jobId = rest.slice(colon + 1);
  if (jobId.length === 0) return null;
  // Skip per-queue metadata keys (`wait`, `meta`, `id`, etc.). Most
  // reserved suffixes never appear as a prefix of a real job id, so
  // matching on the first segment is enough. The one special case is
  // `repeat`: bare `bull:<queue>:repeat` is the zset of repeatable-job
  // configs (reserved), but `bull:<queue>:repeat:<name>:<ts>` IS a
  // per-instance job hash (valid). Distinguish by checking for any
  // additional colon-segment beyond the literal `repeat`.
  const firstSegment = jobId.includes(":") ? jobId.slice(0, jobId.indexOf(":")) : jobId;
  if (RESERVED_QUEUE_SUFFIXES.has(firstSegment)) {
    const isRepeatInstance = firstSegment === "repeat" && jobId.length > "repeat".length + 1;
    if (!isRepeatInstance) return null;
  }
  return { queue, jobId };
}

/** Test if a hash-field value is corrupt (would throw at JSON.parse).
 *  Returns null on success, or a parse-error message string on failure.
 *  Treats null/empty-string as "absent, not corrupt" — BullMQ tolerates
 *  missing fields. Pure / deterministic. */
export function isFieldCorrupt(value: string | null | undefined): string | null {
  if (value == null || value === "") return null;
  try {
    JSON.parse(value);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// ─── Main path ───────────────────────────────────────────────────────────

interface CorruptJob {
  queue: string;
  jobId: string;
  field: string;
  reason: string;
}

interface QueueSummary {
  scanned: number;
  corrupt: number;
}

/** Parse the `--field=<name>` CLI flag. Defaults to `"all"` when absent.
 *  Exported for unit tests; throws with an enumerated allowed list on
 *  invalid input so an operator typo fails loud instead of silently
 *  scanning the wrong field. */
export function parseFieldFlag(argv: string[]): JsonField {
  const arg = argv.find((a) => a.startsWith("--field="));
  if (arg === undefined) return "all";
  const v = arg.slice("--field=".length);
  if (v === "all" || (JSON_FIELDS as readonly string[]).includes(v)) return v as JsonField;
  throw new Error(`Invalid --field=${v}. Allowed: all, ${JSON_FIELDS.join(", ")}`);
}

async function* scanAllJobKeys(redis: Redis): AsyncGenerator<string> {
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", "bull:*", "COUNT", 500);
    cursor = next;
    for (const k of keys) yield k;
  } while (cursor !== "0");
}

async function checkJobCorruption(
  redis: Redis,
  key: string,
  fields: readonly JsonField[],
): Promise<{ field: string; reason: string } | null> {
  for (const field of fields) {
    const value = await redis.hget(key, field as string);
    const reason = isFieldCorrupt(value);
    if (reason !== null) return { field: field as string, reason };
  }
  return null;
}

async function removeCorruptJob(redis: Redis, queue: string, jobId: string): Promise<void> {
  const prefix = `bull:${queue}`;
  const hashKey = `${prefix}:${jobId}`;
  // Strip from every state container BEFORE deleting the hash; matches
  // the BullMQ canonical removal order.
  const pipeline = redis.pipeline();
  for (const state of LIST_STATES) pipeline.lrem(`${prefix}:${state}`, 0, jobId);
  for (const state of ZSET_STATES) pipeline.zrem(`${prefix}:${state}`, jobId);
  for (const state of SET_STATES) pipeline.srem(`${prefix}:${state}`, jobId);
  pipeline.del(hashKey);
  await pipeline.exec();
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const fieldFlag = parseFieldFlag(process.argv);
  const fieldsToCheck = fieldFlag === "all" ? JSON_FIELDS : [fieldFlag];

  const redis = new IORedis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    maxRetriesPerRequest: null,
  });

  const corrupt: CorruptJob[] = [];
  const summary: Record<string, QueueSummary> = {};
  for (const q of QUEUE_NAMES) summary[q] = { scanned: 0, corrupt: 0 };
  const knownQueues = new Set(QUEUE_NAMES);

  try {
    for await (const key of scanAllJobKeys(redis)) {
      const parsed = parseJobKey(key);
      if (parsed === null) continue;
      // Only count queues we know about (avoids inflating numbers for
      // stale queues left over from renames).
      if (!knownQueues.has(parsed.queue)) continue;
      const type = await redis.type(key);
      if (type !== "hash") continue;
      const bucket = summary[parsed.queue];
      if (bucket === undefined) continue;
      bucket.scanned++;
      const fail = await checkJobCorruption(redis, key, fieldsToCheck);
      if (fail === null) continue;
      bucket.corrupt++;
      corrupt.push({ queue: parsed.queue, jobId: parsed.jobId, field: fail.field, reason: fail.reason });
      if (!dryRun) {
        try {
          await removeCorruptJob(redis, parsed.queue, parsed.jobId);
        } catch (removeErr) {
          process.stderr.write(
            `  failed to remove ${parsed.queue}/${parsed.jobId}: ${removeErr instanceof Error ? removeErr.message : String(removeErr)}\n`,
          );
        }
      }
    }
  } finally {
    await redis.quit();
  }

  process.stdout.write(`Scanned ${QUEUE_NAMES.length} queues (--field=${fieldFlag}):\n`);
  for (const [q, s] of Object.entries(summary)) {
    process.stdout.write(`  ${q}: ${s.scanned} jobs, ${s.corrupt} corrupt\n`);
  }
  if (corrupt.length === 0) {
    process.stdout.write(`\nNo corrupt jobs found. Nothing to purge.\n`);
    return;
  }
  if (!dryRun) {
    process.stderr.write(
      `\n⚠️  Removing ${corrupt.length} corrupt job(s) — pass --dry-run to inspect first.\n`,
    );
  }
  process.stdout.write(`\n${dryRun ? "WOULD remove" : "Removed"} ${corrupt.length} corrupt job(s):\n`);
  for (const c of corrupt) {
    process.stdout.write(`  - ${c.queue}/${c.jobId} field=${c.field}  (${c.reason})\n`);
  }
  if (dryRun) {
    process.stdout.write(`\nRe-run without --dry-run to actually remove them.\n`);
  }
}

// Only run main() when executed as a script (not when imported by tests).
const isDirectRun = import.meta.url === `file://${process.argv[1]}`;
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`Purge failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
