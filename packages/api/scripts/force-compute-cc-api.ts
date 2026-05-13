// Force the worker to recompute freshness for the cc_api pages so the
// new RepoChangeEvent (injected by simulate-cc-api-push.ts) actually
// participates in the decision. Enqueues directly with pageIds so the
// worker doesn't have to scan the whole org.

import { Queue } from "bullmq";
import IORedis from "ioredis";
import { JOBS, QUEUES } from "@antatlas/shared";
import { config } from "../src/config.js";

const ORG_ID = "32a1d3f1-e683-40d7-8605-93ff3f0d3c20";
const PAGE_IDS = [
  "4f146e6b-501b-4c2a-b440-b99160f34c1a", // cc_api Page 2 test
  "78968afc-a8e8-478e-a042-bd03a5e336a6", // cc_api — Technical Documentation
];

async function main() {
  const redis = new IORedis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    maxRetriesPerRequest: null,
  });
  const freshnessQueue = new Queue(QUEUES.FRESHNESS_COMPUTATION, { connection: redis });
  try {
    await freshnessQueue.add(JOBS.COMPUTE_FRESHNESS, { orgId: ORG_ID, pageIds: PAGE_IDS });
    console.log(`✓ Enqueued COMPUTE_FRESHNESS for ${PAGE_IDS.length} pages`);
  } finally {
    await freshnessQueue.close();
    await redis.quit();
  }
}

main().catch((err) => {
  console.error("Force-compute failed:", err);
  process.exit(1);
});
