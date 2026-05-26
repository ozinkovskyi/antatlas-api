import type { FastifyInstance } from "fastify";
import { PrismaClient } from "@prisma/client";
import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";

const prisma = new PrismaClient();

// Svix signatures use a base64-encoded HMAC-SHA256 over
// `${svix_id}.${svix_timestamp}.${body}` keyed by the base64-decoded
// portion of `whsec_<...>`. Multiple sigs can be present in the
// `svix-signature` header, space-separated, each as `v1,<base64>`.
// We accept the message if any `v1` sig matches, mirroring Clerk's
// own verifier behaviour.
function verifySvixSignature(args: {
  body: string;
  svixId: string;
  svixTimestamp: string;
  svixSignature: string;
  secret: string;
  now?: number;
  toleranceSeconds?: number;
}): { ok: true } | { ok: false; reason: string } {
  const tolerance = args.toleranceSeconds ?? 5 * 60;
  const now = args.now ?? Math.floor(Date.now() / 1000);
  const ts = Number(args.svixTimestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "bad_timestamp" };
  if (Math.abs(now - ts) > tolerance) return { ok: false, reason: "stale_or_skewed" };

  if (!args.secret.startsWith("whsec_")) return { ok: false, reason: "bad_secret_format" };
  const secretBytes = Buffer.from(args.secret.slice("whsec_".length), "base64");
  if (secretBytes.length === 0) return { ok: false, reason: "empty_secret" };

  const signedContent = `${args.svixId}.${args.svixTimestamp}.${args.body}`;
  const expected = createHmac("sha256", secretBytes).update(signedContent).digest();

  const presented = args.svixSignature.split(" ").map((s) => s.trim());
  for (const versioned of presented) {
    const commaIdx = versioned.indexOf(",");
    if (commaIdx < 0) continue;
    const version = versioned.slice(0, commaIdx);
    const sigB64 = versioned.slice(commaIdx + 1);
    if (version !== "v1") continue;
    let sigBytes: Buffer;
    try {
      sigBytes = Buffer.from(sigB64, "base64");
    } catch {
      continue;
    }
    if (sigBytes.length === expected.length && timingSafeEqual(sigBytes, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: "no_matching_signature" };
}

type ClerkMembershipEvent = {
  type: string;
  data: {
    id?: string;
    organization?: { id?: string };
    public_user_data?: { user_id?: string };
    role?: string;
  };
};

export async function clerkWebhookRoutes(fastify: FastifyInstance) {
  // Scoped plugin so the raw-string content-type parser doesn't leak
  // into the rest of the API (mirrors the GitHub webhook pattern in
  // routes/github.ts).
  fastify.register(async (app) => {
    app.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (_req, body, done) => done(null, body),
    );

    app.post("/api/v1/webhooks/clerk", async (request, reply) => {
      // 503 when the secret isn't configured. Better than 200/202: surfaces
      // misconfiguration immediately in Clerk's delivery dashboard, and
      // distinguishes "we don't accept this yet" from "we accepted it".
      if (!config.CLERK_WEBHOOK_SECRET) {
        return reply.code(503).send({ error: "clerk_webhook_not_configured" });
      }

      const rawBody = request.body as string;
      const svixId = request.headers["svix-id"] as string | undefined;
      const svixTimestamp = request.headers["svix-timestamp"] as string | undefined;
      const svixSignature = request.headers["svix-signature"] as string | undefined;

      const sigCheck =
        svixId && svixTimestamp && svixSignature
          ? verifySvixSignature({
              body: rawBody,
              svixId,
              svixTimestamp,
              svixSignature,
              secret: config.CLERK_WEBHOOK_SECRET,
            })
          : ({ ok: false, reason: "missing_headers" } as const);

      fastify.log.info(
        {
          svixId: svixId ?? null,
          bodyBytes: rawBody?.length ?? 0,
          hasAllHeaders: Boolean(svixId && svixTimestamp && svixSignature),
          signatureValid: sigCheck.ok,
        },
        "clerk.webhook.received",
      );

      if (!sigCheck.ok) {
        return reply.code(401).send({ error: "invalid_signature", reason: sigCheck.reason });
      }

      let event: ClerkMembershipEvent;
      try {
        event = JSON.parse(rawBody);
      } catch {
        return reply.code(400).send({ error: "invalid_json" });
      }

      const clerkOrgId = event.data?.organization?.id;
      const clerkUserId = event.data?.public_user_data?.user_id;

      // Idempotent ack on the events we ignore. Clerk will replay any 5xx,
      // and we don't want it to drown the dashboard with redeliveries.
      if (event.type === "organizationMembership.updated") {
        return reply.code(200).send({ received: true, action: "ignored_until_tier_b" });
      }
      if (
        event.type !== "organizationMembership.created" &&
        event.type !== "organizationMembership.deleted"
      ) {
        return reply.code(200).send({ received: true, action: "unhandled_event_type" });
      }

      if (!clerkOrgId || !clerkUserId) {
        return reply.code(400).send({ error: "missing_org_or_user_in_payload" });
      }

      const org = await prisma.organization.findUnique({
        where: { clerkOrgId },
        select: { id: true },
      });
      if (!org) {
        // No-op: the AntAtlas org for this Clerk org hasn't been provisioned
        // yet (user hasn't signed in). Clerk will not replay this; the user's
        // first sign-in will create the org and they'll be inserted via the
        // creator backfill or a future replay-aware reconciliation step.
        return reply
          .code(200)
          .send({ received: true, action: "no_antatlas_org_for_clerk_org" });
      }

      if (event.type === "organizationMembership.created") {
        // Upsert with "update: { deactivatedAt: null }" so a re-add after a
        // soft-delete reactivates the row in place. `role` is NOT touched on
        // update — preserves the "owner" backfill from A1 if the creator's
        // own .created event arrives after we've already seeded them.
        await prisma.organizationMember.upsert({
          where: {
            orgId_clerkUserId: { orgId: org.id, clerkUserId },
          },
          create: { orgId: org.id, clerkUserId, role: "member" },
          update: { deactivatedAt: null },
        });
        return reply.code(200).send({ received: true, action: "membership_upserted" });
      }

      // organizationMembership.deleted → soft delete. We don't physically
      // remove the row so historical `MatchDecisionLog.decidedByUserId`
      // references still resolve to a display name on the UI.
      const updated = await prisma.organizationMember.updateMany({
        where: { orgId: org.id, clerkUserId, deactivatedAt: null },
        data: { deactivatedAt: new Date() },
      });
      return reply
        .code(200)
        .send({ received: true, action: "membership_soft_deleted", count: updated.count });
    });
  });
}
