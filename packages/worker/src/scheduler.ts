import { Queue } from "bullmq";
import type IORedis from "ioredis";
import { QUEUES, JOBS } from "@antatlas/shared";
import { config } from "./config.js";
import { baseLogger } from "./lib/logger.js";

const logger = baseLogger("scheduler");

// S4.1 — sweep orphan scheduler-iteration job keys before upsert.
//
// Backstory: BullMQ's `upsertJobScheduler` throws
// "job ID already exists" when a prior iteration job for the same
// schedulerId is still in the queue (e.g. left behind by a SIGKILL'd
// worker mid-iteration). `removeJobScheduler` (called below as belt
// + suspenders) clears the scheduler's registry entry in BullMQ 5.71
// but does NOT delete the orphan iteration job keys at
// `bull:<queueName>:repeat:<schedulerId>:<timestamp>`. Without this
// sweep, the only recovery is a manual `redis-cli del` over the
// orphan pattern — confirmed today after 55 orphan keys accumulated
// across SIGKILL'd boots.
//
// Pattern is scoped to the specific schedulerId we're about to
// recreate, so we can't accidentally nuke unrelated scheduler data.
export async function clearOrphanIterations(queue: Queue, schedulerId: string): Promise<number> {
  // BullMQ's RedisClient union type doesn't expose scanStream (the
  // narrowed surface for cluster compatibility). We don't support
  // cluster mode anywhere — the connection is always a plain
  // IORedis instance, so the cast is sound and the alternative
  // (manual SCAN cursor loop) is just more boilerplate.
  const client = (await queue.client) as unknown as IORedis;
  const pattern = `bull:${queue.name}:repeat:${schedulerId}:*`;
  const stream = client.scanStream({ match: pattern, count: 100 });
  let deleted = 0;
  for await (const keys of stream as AsyncIterable<string[]>) {
    if (keys.length > 0) {
      await client.del(...keys);
      deleted += keys.length;
    }
  }
  return deleted;
}

export async function setupScheduler(connection: { host: string; port: number }) {
  const syncQueue = new Queue(QUEUES.GITHUB_INGESTION, { connection });

  // Remove first, then upsert. Defensive against a SIGKILL'd prior
  // worker leaving a scheduler-iteration job in `delayed` state —
  // BullMQ's `upsertJobScheduler` throws "job ID already exists" when
  // it tries to add the same iteration ID on top of the orphan. The
  // remove is idempotent (no-op if the scheduler doesn't exist) so
  // first-boot stays clean too. Then SCAN+DEL the iteration keys
  // that `removeJobScheduler` leaves behind.
  await syncQueue.removeJobScheduler("nightly-sync").catch(() => {});
  await syncQueue.removeJobScheduler("nightly-retention-reap").catch(() => {});
  await syncQueue.removeJobScheduler("local-polling-fallback").catch(() => {});
  await clearOrphanIterations(syncQueue, "nightly-sync");
  await clearOrphanIterations(syncQueue, "nightly-retention-reap");
  await clearOrphanIterations(syncQueue, "local-polling-fallback");

  // Run full sync every night at 2 AM UTC
  await syncQueue.upsertJobScheduler(
    "nightly-sync",
    { pattern: "0 2 * * *" },
    {
      name: JOBS.NIGHTLY_FULL_SYNC,
      data: {},
    },
  );

  // P2.7 — nightly retention sweep at 3 AM UTC. One-hour offset from the
  // sync gives the sync a clear window before the reaper opens delete
  // transactions on tables it might still be writing to.
  await syncQueue.upsertJobScheduler(
    "nightly-retention-reap",
    { pattern: "0 3 * * *" },
    {
      name: JOBS.REAP_RETENTION,
      data: {},
    },
  );

  const registered = ["nightly-sync (0 2 * * *)", "nightly-retention-reap (0 3 * * *)"];

  // Local-dev safety net for missing webhook delivery to localhost. Off by
  // default in deployed-dev and prod. Uses repeat.every (ms) rather than a
  // cron pattern so sub-minute intervals work consistently across BullMQ
  // versions; cron patterns can't express seconds in older parsers.
  if (config.ENABLE_LOCAL_POLLING_FALLBACK) {
    const everyMs = config.LOCAL_POLLING_INTERVAL_SECONDS * 1000;
    await syncQueue.upsertJobScheduler(
      "local-polling-fallback",
      { every: everyMs },
      {
        name: JOBS.POLL_ALL_REPOS_FOR_CHANGES,
        data: {},
        opts: { removeOnComplete: 100, removeOnFail: 50 },
      },
    );
    registered.push(`local-polling-fallback (every ${config.LOCAL_POLLING_INTERVAL_SECONDS}s)`);
  }

  logger.info({ registered }, "Schedulers registered");
}
