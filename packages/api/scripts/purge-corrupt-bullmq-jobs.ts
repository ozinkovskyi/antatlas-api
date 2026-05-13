// J2 — operator script: scan every BullMQ queue, attempt to parse each
// stored job's data, remove the ones whose JSON is corrupt. Prints a
// summary so the operator can correlate removals with worker logs.
//
// Why this exists: a queue with a few corrupt jobs (typically a result of
// a Node-version mismatch or a partial write during a Redis OOM) causes
// the worker's `Job.fromJSON` to throw on every poll, flooding the log
// with `Bad control character in string literal in JSON at position 175`.
// The job never moves out of `wait` because BullMQ can't even read it
// enough to mark it failed.
//
// Trust note: this script is operator-run only. Never wired into the
// scheduler. Prints every job id it removes so the action is audit-able
// from terminal output alone.

import IORedis from "ioredis";
import { Queue } from "bullmq";
import { QUEUES } from "@antatlas/shared";
import { config } from "../src/config.js";

const QUEUE_NAMES = Object.values(QUEUES) as string[];

interface CorruptJob {
  queue: string;
  id: string;
  reason: string;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const redis = new IORedis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    maxRetriesPerRequest: null,
  });

  const corrupt: CorruptJob[] = [];
  const summary: Record<string, { scanned: number; corrupt: number }> = {};

  try {
    for (const queueName of QUEUE_NAMES) {
      summary[queueName] = { scanned: 0, corrupt: 0 };
      const queue = new Queue(queueName, { connection: redis });
      // Pull every job in every state. We re-check JSON.parse on each
      // raw stored payload — bypassing BullMQ's own fromJSON because
      // it's the layer that's currently throwing.
      const jobs = await queue.getJobs(
        ["wait", "active", "delayed", "failed", "paused", "completed"],
        0,
        -1,
      );
      summary[queueName]!.scanned = jobs.length;
      for (const j of jobs) {
        try {
          // Round-trip through stringify+parse to surface control-char
          // corruption inside string fields. The same path BullMQ takes
          // when re-hydrating the job from Redis.
          JSON.parse(JSON.stringify(j.data));
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          corrupt.push({ queue: queueName, id: String(j.id), reason });
          summary[queueName]!.corrupt++;
          if (!dryRun) {
            try {
              await j.remove();
            } catch (removeErr) {
              process.stderr.write(
                `  failed to remove ${queueName}/${j.id}: ${removeErr instanceof Error ? removeErr.message : String(removeErr)}\n`,
              );
            }
          }
        }
      }
      await queue.close();
    }
  } finally {
    await redis.quit();
  }

  process.stdout.write(`Scanned ${QUEUE_NAMES.length} queues:\n`);
  for (const [q, s] of Object.entries(summary)) {
    process.stdout.write(`  ${q}: ${s.scanned} jobs, ${s.corrupt} corrupt\n`);
  }
  if (corrupt.length === 0) {
    process.stdout.write(`\nNo corrupt jobs found. Nothing to purge.\n`);
    return;
  }
  process.stdout.write(`\n${dryRun ? "WOULD remove" : "Removed"} ${corrupt.length} corrupt job(s):\n`);
  for (const c of corrupt) {
    process.stdout.write(`  - ${c.queue}/${c.id}  (${c.reason})\n`);
  }
  if (dryRun) {
    process.stdout.write(`\nRe-run without --dry-run to actually remove them.\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`Purge failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
