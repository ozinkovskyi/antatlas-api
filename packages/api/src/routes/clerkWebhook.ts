import type { FastifyInstance } from "fastify";
import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config.js";

import { prisma } from "../lib/prisma.js";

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
    // Clerk membership id (`orgmem_…`). Always present.
    id?: string;
    organization?: { id?: string };
    // Can be NULL on .deleted when the user account itself was deleted
    // before the membership event fired — we still want to soft-delete
    // the AntAtlas row in that case, so we fall back to `data.id`.
    public_user_data?: { user_id?: string } | null;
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
        // Log the precise failure reason (already logged above as part of
        // `signatureValid: false`), but NEVER leak it to the caller — it
        // would let an attacker distinguish bad-clock from bad-secret from
        // missing-headers and probe for misconfigurations.
        return reply.code(401).send({ error: "invalid_signature" });
      }

      // B6 — webhook delivery dedup. Insert before processing; the unique
      // (provider, svixId) constraint surfaces redeliveries as a P2002
      // which we ack with 200 (idempotent no-op). Guards future side
      // effects (audit rows, Slack pings) from firing twice when Clerk
      // retries on a transient 5xx.
      try {
        await prisma.processedWebhookEvent.create({
          data: { provider: "clerk", svixId: svixId! },
        });
      } catch (err) {
        const isDuplicate =
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          (err as { code: string }).code === "P2002";
        if (isDuplicate) {
          fastify.log.info({ svixId }, "clerk.webhook.duplicate_delivery_acked");
          return reply.code(200).send({ received: true, action: "duplicate" });
        }
        throw err;
      }

      let event: ClerkMembershipEvent;
      try {
        event = JSON.parse(rawBody);
      } catch {
        return reply.code(400).send({ error: "invalid_json" });
      }

      const clerkOrgId = event.data?.organization?.id;
      const clerkUserId = event.data?.public_user_data?.user_id ?? null;
      const membershipId = event.data?.id ?? null;

      // Idempotent ack on the events we ignore. Clerk will replay any 5xx,
      // and we don't want it to drown the dashboard with redeliveries.
      if (event.type === "organizationMembership.updated") {
        // TODO Tier B: map Clerk `admin`/`basic_member` → AntAtlas role
        // and apply it here. For now we deliberately do nothing.
        return reply.code(200).send({ received: true, action: "ignored_until_tier_b" });
      }
      if (
        event.type !== "organizationMembership.created" &&
        event.type !== "organizationMembership.deleted"
      ) {
        return reply.code(200).send({ received: true, action: "unhandled_event_type" });
      }

      if (!clerkOrgId) {
        return reply.code(400).send({ error: "missing_org_in_payload" });
      }

      // For .created we MUST have a user id — there's nothing to upsert
      // without it. For .deleted we tolerate a null `public_user_data` (a
      // legitimate Clerk shape when the underlying user account was
      // deleted before the membership event fired) and fall back to the
      // membership id to locate the row.
      if (event.type === "organizationMembership.created" && !clerkUserId) {
        return reply.code(400).send({ error: "missing_user_in_payload" });
      }

      const org = await prisma.organization.findUnique({
        where: { clerkOrgId },
        select: {
          id: true,
          settings: { select: { memberCap: true } },
        },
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
        // B15 / ADR-002 — Clerk role → AntAtlas role mapping:
        //   Clerk "admin"        → AntAtlas Owner
        //   Clerk "basic_member" → AntAtlas Viewer  (default)
        //   any other Clerk role → AntAtlas Viewer (defense-in-depth)
        // Approver is NEVER assigned by webhook — Owners must promote
        // members to Approver explicitly via Settings UI. Documented
        // in ADR-002 to avoid "10 Clerk admins → 10 Owners" sprawl.
        const clerkRole = event.data?.role;
        const antatlasRole = clerkRole === "admin" ? "Owner" : "Viewer";
        const memberCap = org.settings?.memberCap ?? 5;

        // v2 — member-cap gate. Count active members + upsert in a single
        // Serializable transaction so two concurrent Clerk redeliveries
        // can't both pass the count check and push the org over cap.
        // The upsert's `update: { deactivatedAt: null }` path is the
        // reactivation case — a re-add of a soft-deleted member doesn't
        // grow the active count, so we let it through even at cap.
        const result = await prisma.$transaction(
          async (tx) => {
            const existing = await tx.organizationMember.findUnique({
              where: {
                orgId_clerkUserId: { orgId: org.id, clerkUserId: clerkUserId! },
              },
              select: { id: true, deactivatedAt: true },
            });
            const isReactivation = existing !== null && existing.deactivatedAt !== null;
            const isAlreadyActive = existing !== null && existing.deactivatedAt === null;

            if (!isReactivation && !isAlreadyActive) {
              const activeCount = await tx.organizationMember.count({
                where: { orgId: org.id, deactivatedAt: null },
              });
              if (activeCount >= memberCap) {
                await tx.orgAuditEvent.create({
                  data: {
                    orgId: org.id,
                    userId: null,
                    action: "membership.rejected.cap",
                    entityType: "organization_member",
                    entityId: null,
                    metadata: {
                      clerkOrgId,
                      clerkUserId,
                      clerkRole: clerkRole ?? null,
                      memberCap,
                      activeCount,
                    },
                  },
                });
                return { action: "rejected_member_cap" as const, memberCap, activeCount };
              }
            }

            await tx.organizationMember.upsert({
              where: {
                orgId_clerkUserId: { orgId: org.id, clerkUserId: clerkUserId! },
              },
              create: { orgId: org.id, clerkUserId: clerkUserId!, role: antatlasRole },
              // role NOT touched on update — preserves prior Owner/Approver
              // promotion if .created arrives after manual role assignment.
              update: { deactivatedAt: null },
            });
            return { action: "membership_upserted" as const };
          },
          { isolationLevel: "Serializable" },
        );

        return reply.code(200).send({ received: true, ...result });
      }

      // organizationMembership.deleted → soft delete. We don't physically
      // remove the row so historical `MatchDecisionLog.decidedByUserId`
      // references still resolve to a display name on the UI.
      //
      // If `public_user_data` was null (user-then-membership delete order),
      // we cannot match by clerkUserId. We don't currently store the Clerk
      // membership id, so the best we can do is no-op + return a distinct
      // action. A future Tier-B migration that adds `clerkMembershipId` to
      // OrganizationMember will close this gap.
      if (!clerkUserId) {
        fastify.log.warn(
          { membershipId, clerkOrgId },
          "clerk.webhook.delete_without_user_id — cannot soft-delete row, see follow-up",
        );
        return reply
          .code(200)
          .send({ received: true, action: "delete_without_user_id" });
      }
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
