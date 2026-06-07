// ATL-014 — API observability plugin.
//
// Wires per-request structured logging on every Fastify route:
//   - generate or accept-validated requestId (rejects malformed
//     inbound headers — see acceptInboundRequestId in @antatlas/shared)
//   - rebind `request.log` with a child logger carrying the requestId
//   - emit one structured `onResponse` line with the canonical fields
//     (method, url, statusCode, durationMs, requestId, orgId, userId)
//
// Designed to run AFTER auth + orgContext so orgId/userId are
// available on request — but defensively reads `?? null` so unauth
// routes (/health, webhooks pre-verification) still emit a clean line.
//
// The plugin does NOT thread `parentRequestId` into BullMQ payloads.
// That handoff is implemented by the per-route `withParentRequestId`
// helper exported alongside this plugin — it's a payload concern, not
// a request-lifecycle concern, so it stays out of the hook chain.

import type { FastifyInstance, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import {
  acceptInboundRequestId,
  generateRequestId,
} from "@antatlas/shared";

declare module "fastify" {
  interface FastifyRequest {
    requestId: string;
  }
}

// Headers Fastify normalises lower-case, so we read the lower-case
// canonical name. The widely-used variants (`X-Request-Id`,
// `X-Correlation-Id`) all flow through.
const REQ_ID_HEADER = "x-request-id";

export const observabilityPlugin = fp(async function observabilityPlugin(
  fastify: FastifyInstance,
) {
  fastify.addHook("onRequest", async (request) => {
    // Header value can be string | string[] | undefined per Fastify
    // types. Coerce to string for the validator; reject anything that
    // doesn't match the strict shape.
    const rawHeader = request.headers[REQ_ID_HEADER];
    const inbound = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const requestId = acceptInboundRequestId(inbound) ?? generateRequestId();
    request.requestId = requestId;
    // Pino logger.child returns a new instance; rebinding it on the
    // request means every downstream `request.log.info(...)` call
    // gets the requestId for free.
    request.log = request.log.child({ requestId });
  });

  fastify.addHook("onResponse", async (request, reply) => {
    // Defensive reads — `request.org` / `request.userId` exist only on
    // scopes that registered orgContext / authenticate. Unauth routes
    // (/health, webhook receivers pre-verification) still produce a
    // valid line.
    const orgId = (request as FastifyRequest & { org?: { id: string } }).org?.id ?? null;
    const userId =
      (request as FastifyRequest & { userId?: string }).userId ?? null;
    request.log.info(
      {
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        durationMs: reply.elapsedTime,
        requestId: request.requestId,
        orgId,
        userId,
      },
      "request.completed",
    );
  });
});

// ATL-014 — payload helper. Each BullMQ `.add()` call that originates
// from an API request should thread the request's `requestId` into the
// job payload so worker logs join back to the API request that
// triggered them. Worker chains (job-enqueues-job) preserve the SAME
// `parentRequestId` to keep the audit story singular.
//
// Usage:
//   await queue.add(JOBS.X, withParentRequestId({ orgId, ...rest }, request));
//
// Optional `request` arg — pre-auth routes or jobs originating from
// non-request contexts pass `undefined` and the payload returns
// unchanged. This keeps the helper compatible with worker self-enqueue
// sites where there is no inbound HTTP request.
export interface WithParentRequestId {
  parentRequestId?: string;
}

export function withParentRequestId<T extends Record<string, unknown>>(
  payload: T,
  request?: FastifyRequest,
): T & WithParentRequestId {
  if (!request) return payload;
  return { ...payload, parentRequestId: request.requestId };
}
