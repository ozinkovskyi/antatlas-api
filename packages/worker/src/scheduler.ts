import { Queue } from "bullmq";
import { QUEUES, JOBS } from "@antatlas/shared";

export async function setupScheduler(connection: { host: string; port: number }) {
  const syncQueue = new Queue(QUEUES.GITHUB_INGESTION, { connection });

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

  console.log("Schedulers registered: nightly-sync (0 2 * * *), nightly-retention-reap (0 3 * * *)");
}
