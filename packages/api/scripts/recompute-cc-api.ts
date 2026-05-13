// Trigger the worker's full computeFreshness handler in-process for
// the cc_api pages so both `FreshnessScore` AND `DocFreshnessState`
// reflect the new event-driven path consistently after the Impact-3 fix.

import type { Job } from "bullmq";
import { process as computeFreshness } from "../../worker/src/jobs/computeFreshness.js";

const ORG_ID = "32a1d3f1-e683-40d7-8605-93ff3f0d3c20";
const PAGE_IDS = [
  "4f146e6b-501b-4c2a-b440-b99160f34c1a", // cc_api Page 2 test
  "78968afc-a8e8-478e-a042-bd03a5e336a6", // cc_api — Technical Documentation
];

// Synthetic BullMQ Job — only the fields the handler actually reads.
const job = {
  id: "recompute-cc-api",
  name: "compute-freshness",
  data: { orgId: ORG_ID, pageIds: PAGE_IDS },
} as unknown as Job<{ orgId: string; pageIds?: string[] }>;

async function main() {
  await computeFreshness(job);
  console.log("✓ computeFreshness completed for cc_api pages");
}

main().catch((err) => {
  console.error("Recompute failed:", err);
  process.exit(1);
});
