// Operator script — local-dev load-test harness for the worker.
//
// Measures whether the current single-process worker architecture has
// a meaningful contention hot spot when long LLM jobs (drafter) run
// alongside short jobs (freshness compute). Pre-committed threshold
// for the #81 workers-split decision (see
// docs/backlog/bullmq-job-classes.md):
//
//   contention ratio = p95(freshness | mixed) / p95(freshness | baseline)
//   ratio ≥ 1.5×  → workers-split (#81) in scope
//   OR worker process disappears (crash) during mixed phase → also in scope
//   OR worker RSS grows ≥ 2× during mixed phase → also in scope (memory pressure)
//
// Both phases enqueue real BullMQ jobs against the running worker.
// Synthetic drafter jobs hit Anthropic ($-cost) but capped at 3
// concurrent over 2 min ≈ a few cents.
//
// Local-dev only — never run against a production worker.

import { PrismaClient } from "@prisma/client";
import { Queue, QueueEvents } from "bullmq";
import IORedis from "ioredis";
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import {
  JOBS,
  QUEUES,
  type ComputeFreshnessPayload,
  type GenerateDocUpdateDraftPayload,
} from "@antatlas/shared";

const BASELINE_DURATION_MS = 60_000;
const MIXED_DURATION_MS = 120_000;
const FRESHNESS_PER_SECOND = 1;
const CONCURRENT_DRAFTERS = 3;
const RSS_SAMPLE_INTERVAL_MS = 5_000;

// Pre-committed thresholds — don't motivate-reason post hoc.
const CONTENTION_RATIO_THRESHOLD = 1.5;
const RSS_GROWTH_RATIO_THRESHOLD = 2.0;

function p(arr: number[], q: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(q * sorted.length));
  return sorted[idx]!;
}

function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function readWorkerPid(): number | null {
  try {
    const raw = readFileSync(
      "/Users/vozinkovskyi/dev/antatlas/antatlas-api/.pids/worker.pid",
      "utf8",
    ).trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

function readRssKb(pid: number): number | null {
  try {
    const out = execSync(`ps -o rss= -p ${pid}`, { encoding: "utf8" }).trim();
    const kb = Number.parseInt(out, 10);
    return Number.isFinite(kb) ? kb : null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    execSync(`ps -p ${pid} -o pid=`, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

interface PhaseSamples {
  freshnessLatencies: number[];
  drafterCompleted: number;
  rssSamplesKb: number[];
}

async function runPhase(opts: {
  label: string;
  durationMs: number;
  enqueueDrafters: boolean;
  prisma: PrismaClient;
  freshnessQueue: Queue;
  llmQueue: Queue;
  freshEvents: QueueEvents;
  llmEvents: QueueEvents;
  workerPid: number | null;
  orgId: string;
  proposalIds: string[];
}): Promise<PhaseSamples> {
  const {
    label, durationMs, enqueueDrafters,
    freshnessQueue, llmQueue, freshEvents, llmEvents,
    workerPid, orgId, proposalIds,
  } = opts;

  console.log(`\n=== ${label} (${durationMs / 1000}s) ===`);

  const freshnessLatencies: number[] = [];
  const rssSamplesKb: number[] = [];
  let drafterCompleted = 0;

  // Track enqueue times so we can compute latency (enqueue → completed).
  const freshJobStartedAt = new Map<string, number>();
  const freshOnCompleted = (args: { jobId: string }) => {
    const t = freshJobStartedAt.get(args.jobId);
    if (t !== undefined) {
      freshnessLatencies.push(Date.now() - t);
      freshJobStartedAt.delete(args.jobId);
    }
  };
  const drafterOnCompleted = () => {
    drafterCompleted += 1;
  };
  freshEvents.on("completed", freshOnCompleted);
  llmEvents.on("completed", drafterOnCompleted);

  // RSS sampler.
  let rssTimer: NodeJS.Timeout | null = null;
  if (workerPid !== null) {
    rssTimer = setInterval(() => {
      const rss = readRssKb(workerPid);
      if (rss !== null) rssSamplesKb.push(rss);
    }, RSS_SAMPLE_INTERVAL_MS);
  }

  // Freshness enqueue stream — 1/sec for the phase duration.
  const freshnessTimer = setInterval(async () => {
    try {
      const job = await freshnessQueue.add(
        JOBS.COMPUTE_FRESHNESS,
        { orgId } satisfies ComputeFreshnessPayload,
        { removeOnComplete: true, removeOnFail: true },
      );
      if (job.id) freshJobStartedAt.set(String(job.id), Date.now());
    } catch (err) {
      console.error(`Failed to enqueue freshness:`, err);
    }
  }, 1000 / FRESHNESS_PER_SECOND);

  // Drafter enqueue (mixed phase only). Cycle through proposalIds so we
  // exercise different rows.
  let drafterTimer: NodeJS.Timeout | null = null;
  let cycleIdx = 0;
  if (enqueueDrafters && proposalIds.length > 0) {
    const enqueueOneRound = async () => {
      for (let i = 0; i < CONCURRENT_DRAFTERS; i++) {
        const pid = proposalIds[(cycleIdx + i) % proposalIds.length]!;
        try {
          await llmQueue.add(
            JOBS.GENERATE_DOC_UPDATE_DRAFT,
            { orgId, proposalId: pid } satisfies GenerateDocUpdateDraftPayload,
            { removeOnComplete: true, removeOnFail: true },
          );
        } catch (err) {
          console.error(`Failed to enqueue drafter:`, err);
        }
      }
      cycleIdx = (cycleIdx + CONCURRENT_DRAFTERS) % Math.max(proposalIds.length, 1);
    };
    await enqueueOneRound();
    // Re-trigger every 30s so we maintain pressure through the phase.
    drafterTimer = setInterval(enqueueOneRound, 30_000);
  }

  await new Promise((r) => setTimeout(r, durationMs));

  clearInterval(freshnessTimer);
  if (drafterTimer) clearInterval(drafterTimer);
  if (rssTimer) clearInterval(rssTimer);

  // Give in-flight freshness jobs a final 10s to complete so latencies
  // aren't artificially truncated by phase end.
  console.log(`  Phase ${label}: draining 10s for in-flight completions…`);
  await new Promise((r) => setTimeout(r, 10_000));

  freshEvents.off("completed", freshOnCompleted);
  llmEvents.off("completed", drafterOnCompleted);

  return { freshnessLatencies, drafterCompleted, rssSamplesKb };
}

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  const redis = new IORedis({
    host: process.env.REDIS_HOST ?? "localhost",
    port: Number(process.env.REDIS_PORT ?? 6379),
    maxRetriesPerRequest: null,
  });

  try {
    // Find a real orgId and 1+ open proposalIds so the drafter has
    // something to work on. (It may noop-idempotent — fine for our
    // load test; what matters is the job goes through the worker.)
    const org = await prisma.organization.findFirst({ select: { id: true } });
    if (!org) {
      console.error("No Organization rows in DB — can't run load test.");
      process.exit(1);
    }
    const orgId = org.id;

    const proposals = await prisma.docUpdateProposal.findMany({
      where: { status: "open" },
      select: { id: true },
      take: 5,
    });
    const proposalIds = proposals.map((p) => p.id);

    if (proposalIds.length === 0) {
      console.error("No open proposals — drafter would noop. Need at least 1 open proposal to load-test the LLM path.");
      process.exit(1);
    }

    const workerPid = readWorkerPid();
    if (workerPid === null || !pidAlive(workerPid)) {
      console.error("Worker process not running (no PID file or PID dead). Start it before load-testing.");
      process.exit(1);
    }

    console.log(`Worker PID: ${workerPid}`);
    console.log(`Org: ${orgId}`);
    console.log(`Open proposals to cycle: ${proposalIds.length} (${proposalIds.slice(0, 3).join(", ")}${proposalIds.length > 3 ? "…" : ""})`);

    const freshnessQueue = new Queue(QUEUES.FRESHNESS_COMPUTATION, { connection: redis });
    const llmQueue = new Queue(QUEUES.LLM_ANALYSIS, { connection: redis });
    const freshEvents = new QueueEvents(QUEUES.FRESHNESS_COMPUTATION, { connection: redis.duplicate() });
    const llmEvents = new QueueEvents(QUEUES.LLM_ANALYSIS, { connection: redis.duplicate() });
    await Promise.all([freshEvents.waitUntilReady(), llmEvents.waitUntilReady()]);

    // ── Baseline ──────────────────────────────────────────────────
    const baseline = await runPhase({
      label: "BASELINE (freshness 1/s only)",
      durationMs: BASELINE_DURATION_MS,
      enqueueDrafters: false,
      prisma, freshnessQueue, llmQueue, freshEvents, llmEvents,
      workerPid, orgId, proposalIds,
    });

    // ── Mixed ─────────────────────────────────────────────────────
    const mixed = await runPhase({
      label: "MIXED (freshness 1/s + 3 concurrent drafters)",
      durationMs: MIXED_DURATION_MS,
      enqueueDrafters: true,
      prisma, freshnessQueue, llmQueue, freshEvents, llmEvents,
      workerPid, orgId, proposalIds,
    });

    // ── Cleanup ───────────────────────────────────────────────────
    await freshEvents.close();
    await llmEvents.close();
    await freshnessQueue.close();
    await llmQueue.close();

    // ── Compute verdict ──────────────────────────────────────────
    const baselineP50 = p(baseline.freshnessLatencies, 0.5);
    const baselineP95 = p(baseline.freshnessLatencies, 0.95);
    const baselineP99 = p(baseline.freshnessLatencies, 0.99);
    const mixedP50 = p(mixed.freshnessLatencies, 0.5);
    const mixedP95 = p(mixed.freshnessLatencies, 0.95);
    const mixedP99 = p(mixed.freshnessLatencies, 0.99);

    const contentionRatio = baselineP95 > 0 ? mixedP95 / baselineP95 : 0;

    const rssStart = mixed.rssSamplesKb[0] ?? 0;
    const rssPeak = mixed.rssSamplesKb.length > 0 ? Math.max(...mixed.rssSamplesKb) : 0;
    const rssRatio = rssStart > 0 ? rssPeak / rssStart : 0;

    const workerAlive = pidAlive(workerPid);

    const contentionFire = contentionRatio >= CONTENTION_RATIO_THRESHOLD;
    const rssFire = rssRatio >= RSS_GROWTH_RATIO_THRESHOLD;
    const crashFire = !workerAlive;
    const finalShip = contentionFire || rssFire || crashFire;

    console.log(`\n=== Worker load-test harness (mixed-class contention) ===\n`);
    console.log(`Baseline (${BASELINE_DURATION_MS / 1000}s, ${FRESHNESS_PER_SECOND}/s freshness):`);
    console.log(`  p50: ${fmtMs(baselineP50)}   p95: ${fmtMs(baselineP95)}   p99: ${fmtMs(baselineP99)}   n=${baseline.freshnessLatencies.length}`);
    console.log();
    console.log(`Mixed (${MIXED_DURATION_MS / 1000}s, ${FRESHNESS_PER_SECOND}/s freshness + ${CONCURRENT_DRAFTERS} concurrent drafter):`);
    console.log(`  freshness p50: ${fmtMs(mixedP50)}   p95: ${fmtMs(mixedP95)}   p99: ${fmtMs(mixedP99)}   n=${mixed.freshnessLatencies.length}`);
    console.log(`  drafter completed: ${mixed.drafterCompleted}`);
    console.log(`  worker RSS start: ${(rssStart / 1024).toFixed(1)}MB   peak: ${(rssPeak / 1024).toFixed(1)}MB   delta: ${rssRatio.toFixed(2)}×`);
    console.log(`  worker PID alive at end: ${workerAlive ? "Y" : "N"}`);
    console.log();
    console.log(`Contention ratio (mixed p95 / baseline p95): ${contentionRatio.toFixed(2)}×`);
    console.log(`Threshold: ≥ ${CONTENTION_RATIO_THRESHOLD}× → workers-split (#81) in scope`);
    console.log();
    if (crashFire) console.log(`⚠ Worker crashed during mixed phase → #81 in scope regardless of latency math.`);
    if (rssFire) console.log(`⚠ RSS grew ${rssRatio.toFixed(2)}× during mixed phase → #81 in scope regardless of latency math.`);
    if (contentionFire) console.log(`⚠ Contention ratio ${contentionRatio.toFixed(2)}× ≥ ${CONTENTION_RATIO_THRESHOLD}× → #81 in scope.`);
    console.log();
    console.log(`Final #81 verdict: ${finalShip ? "SHIP-SPLIT" : "CLOSE-DEFERRED"}`);
  } finally {
    await prisma.$disconnect();
    redis.disconnect();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
