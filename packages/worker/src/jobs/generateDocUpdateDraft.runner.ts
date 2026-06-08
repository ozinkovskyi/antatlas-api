// F3 (B2) — production runner for the drafter worker.
//
// Adapter between BullMQ (job-shaped callback) and the pure orchestrator
// (`generateDocUpdateDraft`). Constructs a real DrafterContext with:
//   • prisma — singleton client (Prisma's default pattern)
//   • fetcher — wraps confluence.client.getPageContent via withEphemeralFetch
//   • callClaude — the real Anthropic bridge. We inject `callClaudeExtended`
//     (configurable max_tokens) rather than `callClaude` (hardcoded 2000)
//     because long drafted bodies need a cap matching `consent.maxBodyBytes`
//     to avoid mid-attribute truncation. The orchestrator passes the
//     computed token cap; the production fn forwards it to Anthropic.
//   • ledger — InMemoryTokenLedger for now; B3 swaps to a backed impl
//   • logger — Pino, scoped to drafter.run events
//
// This file is small on purpose: the orchestrator is the testable unit;
// the runner just wires production deps. Keeps the unit-test surface
// (`generateDocUpdateDraft.test.ts`) free of network/I/O mocks.

import type { Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import IORedis, { type Redis } from "ioredis";

import {
  JOBS,
  GenerateDocUpdateDraftPayloadSchema,
  type GenerateDocUpdateDraftPayload,
} from "@antatlas/shared";
import { config } from "../config.js";
import {
  callClaudeExtendedWithUsage,
  modelForRole,
} from "../integrations/claude.client.js";
import { PrismaUsageRecorder } from "../integrations/metered.js";
import {
  getValidToken,
  getPageContent,
} from "../integrations/confluence.client.js";
import { withEphemeralFetch } from "../integrations/withEphemeralFetch.js";

import {
  DEFAULT_DRAFTER_POLICY,
  generateDocUpdateDraft,
  makeDrafterContext,
  type PageBodyFetcher,
} from "./generateDocUpdateDraft.js";
import { RedisTokenLedger, asLedgerRedis } from "./redisTokenLedger.js";
import { baseLogger, sharedLogger } from "../lib/logger.js";

const prisma = new PrismaClient();
const logger = baseLogger("generateDocUpdateDraft");

// Single Redis client for the drafter's token ledger. Distinct from the
// BullMQ connection (BullMQ owns its own; mixing concerns invites lock
// contention). Lazy — only constructed when the first drafter job runs.
let _ledgerRedis: Redis | null = null;
function getLedgerRedis(): Redis {
  if (_ledgerRedis === null) {
    _ledgerRedis = new IORedis({
      host: config.REDIS_HOST,
      port: config.REDIS_PORT,
      maxRetriesPerRequest: null,
    });
  }
  return _ledgerRedis;
}

/** Production fetcher — reads the page body via withEphemeralFetch so the
 *  raw content lifecycle ends inside the function frame (trust gate). */
const productionFetcher: PageBodyFetcher = {
  async fetchPageBody({ orgId, confluencePageId, jobId }) {
    const conn = await getValidToken(orgId);
    return withEphemeralFetch(
      {
        orgId,
        jobId,
        jobName: JOBS.GENERATE_DOC_UPDATE_DRAFT,
        provider: "confluence",
        resource: confluencePageId,
      },
      () => getPageContent(conn.cloudId, confluencePageId, conn.token),
      (raw) => raw ?? null,
    );
  },
};

/** BullMQ entry point. Returns the orchestrator's outcome (also logged). */
export async function processProposalDraft(
  job: Job<GenerateDocUpdateDraftPayload>,
): Promise<void> {
  const logger = sharedLogger("generateDocUpdateDraft", job);
  GenerateDocUpdateDraftPayloadSchema.parse(job.data); // ATL-016
  const { proposalId } = job.data;
  const ledger = new RedisTokenLedger(asLedgerRedis(getLedgerRedis()));
  // Win #15b + #16 — bind the DEFAULT drafter model at the runner edge,
  // but honor an optional per-call override. The orchestrator's adaptive
  // routing (`chooseDrafterRole`) passes a Haiku 4.5 model for simple
  // proposals; complex ones get the default Sonnet 4.6 fallback. Reads
  // config each call so env overrides apply.
  const drafterDefaultModel = modelForRole("drafter");

  // Load orgId once up front so the callClaude closure can record an
  // AiUsageEvent per LLM call. Read-only single-row fetch; cheap. If
  // the proposal is gone the orchestrator's loadProposalContext returns
  // noop-not-found shortly after — no double error path here.
  const proposalForOrg = await prisma.docUpdateProposal.findUnique({
    where: { id: proposalId },
    select: { orgId: true },
  });
  const recorderOrgId = proposalForOrg?.orgId ?? null;
  const recorder = new PrismaUsageRecorder(prisma);

  const ctx = makeDrafterContext({
    prisma,
    fetcher: productionFetcher,
    // A1 — *WithUsage variant so prompt-cache token totals flow into the
    // orchestrator → writeRunLog → DrafterRunLog. The cache tag itself
    // is set inside streamClaude on the system prompt. Commit 2 adds a
    // parallel AiUsageEvent write per call for org-wide accounting;
    // DrafterRunLog stays as the drafter-specific telemetry row.
    callClaude: async (system, user, maxTokens, model) => {
      const resolvedModel = model ?? drafterDefaultModel;
      const result = await callClaudeExtendedWithUsage(
        system,
        user,
        maxTokens ?? 4096,
        resolvedModel,
      );
      if (recorderOrgId) {
        const role =
          resolvedModel === config.LLM_DRAFTER_FAST_MODEL ? "drafter-fast" : "drafter";
        await recorder.recordCall({
          orgId: recorderOrgId,
          role,
          model: resolvedModel,
          usage: result.usage,
          // streamClaude doesn't expose the Anthropic message id today.
          // Drafter orchestrator's (orgId, proposalId) DrafterRunLog
          // already provides per-run uniqueness; retries hit the same
          // outcome path and don't accumulate AiUsageEvent rows that
          // would mislead cost reporting unless the API call truly ran.
          anthropicMessageId: null,
          jobId: job.id,
        });
      }
      return result;
    },
    ledger,
    // Env-driven override on the match-score gate. Default 30 (in
    // DEFAULT_DRAFTER_POLICY); LLM_DRAFTER_MATCH_SCORE_THRESHOLD in .env
    // lets operators tune without code change.
    policy: {
      ...DEFAULT_DRAFTER_POLICY,
      matchScoreThreshold: config.LLM_DRAFTER_MATCH_SCORE_THRESHOLD,
    },
    now: () => new Date(),
    logger,
  });
  const outcome = await generateDocUpdateDraft(ctx, proposalId);
  logger.info({ jobId: job.id, ...outcome }, "drafter.run finished");
}
