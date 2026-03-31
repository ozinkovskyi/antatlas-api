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

  console.log("Nightly sync scheduler registered (0 2 * * *)");
}
