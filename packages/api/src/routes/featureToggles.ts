// ADR-004 — feature-toggle CRUD endpoints.
//
//   GET    /api/v1/feature-toggles            — list resolved values + metadata
//   PUT    /api/v1/feature-toggles/:key       — set per-org override (Owner only)
//   DELETE /api/v1/feature-toggles/:key       — revert to default (Owner only)
//
// Migrated toggles (those with `legacyColumn`) cannot be written through
// this surface during Phase 1 — the legacy /api/v1/settings/* route is
// still authoritative. We return 409 with a `legacyColumn` pointer so
// the UI can route the click to the right place.

import type { FastifyInstance } from "fastify";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  TOGGLES,
  isToggleKey,
  deriveEnabledMirror,
  type ToggleKey,
  type ToggleRegistryEntry,
} from "@antatlas/shared";

import { orgContext } from "../middleware/orgContext.js";
import { requireRole } from "../middleware/requireRole.js";
import { recordAuditEvent } from "../lib/audit.js";
import { resolveAllTogglesForOrg } from "../lib/featureToggles.js";
import { prisma } from "../lib/prisma.js";

const putBodySchema = z.object({
  value: z.union([z.boolean(), z.number(), z.string()]),
});

function entryFor(key: ToggleKey): ToggleRegistryEntry {
  return TOGGLES[key];
}

function valueTypeMatches(value: unknown, expected: ToggleRegistryEntry["valueType"]): boolean {
  if (expected === "boolean") return typeof value === "boolean";
  if (expected === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === "string";
}

export async function featureTogglesRoutes(fastify: FastifyInstance) {
  fastify.register(async (app) => {
    app.addHook("onRequest", app.authenticate);
    app.addHook("onRequest", orgContext);

    // GET — anyone in the org can read the resolved state. Used by the
    // Settings page to render the toggle panel.
    app.get("/api/v1/feature-toggles", async (request, reply) => {
      const resolved = await resolveAllTogglesForOrg(prisma, request.org.id);
      const toggles = resolved.map((r) => {
        const entry = entryFor(r.key);
        return {
          key: r.key,
          kind: entry.kind,
          valueType: entry.valueType,
          value: r.value,
          source: r.source,
          orgOverridable: entry.orgOverridable,
          requiresRole: entry.requiresRole,
          description: entry.description,
          defaultValue: entry.defaultValue,
          // Migrated toggles surface the legacy column so the UI can
          // route writes to the existing route instead of attempting
          // PUT /feature-toggles/:key.
          legacyColumn: entry.legacyColumn ?? null,
          sunset: entry.sunset ?? null,
        };
      });
      return reply.send({ toggles });
    });

    // PUT — upsert a per-org override. Requires Owner role.
    app.put<{ Params: { key: string }; Body: z.infer<typeof putBodySchema> }>(
      "/api/v1/feature-toggles/:key",
      { preHandler: requireRole("Owner") },
      async (request, reply) => {
        const { key } = request.params;
        if (!isToggleKey(key)) {
          return reply.code(404).send({
            error: "UNKNOWN_TOGGLE",
            message: `Unknown toggle key: ${key}`,
          });
        }
        const entry = entryFor(key);

        if (!entry.orgOverridable) {
          return reply.code(409).send({
            error: "NOT_ORG_OVERRIDABLE",
            message: `Toggle ${key} cannot be flipped per-org; flip the env var ${entry.envOverride ?? "(none)"} instead.`,
          });
        }

        if (entry.legacyColumn) {
          return reply.code(409).send({
            error: "USE_LEGACY_ROUTE",
            message:
              `Toggle ${key} is migrated from OrganizationSettings.${entry.legacyColumn}; ` +
              `flip via the existing /api/v1/settings/* route until Phase 2 cuts over.`,
            legacyColumn: entry.legacyColumn,
          });
        }

        const body = putBodySchema.parse(request.body ?? {});
        if (!valueTypeMatches(body.value, entry.valueType)) {
          return reply.code(400).send({
            error: "TYPE_MISMATCH",
            message: `Toggle ${key} expects ${entry.valueType}; received ${typeof body.value}.`,
          });
        }

        // Capture previousValue for audit. `null` when no override row yet.
        const existing = await prisma.featureToggleOverride.findUnique({
          where: { orgId_key: { orgId: request.org.id, key } },
        });
        const previousValue = existing?.value ?? null;

        await prisma.featureToggleOverride.upsert({
          where: { orgId_key: { orgId: request.org.id, key } },
          create: {
            orgId: request.org.id,
            key,
            value: body.value as Prisma.InputJsonValue,
            enabled: deriveEnabledMirror(body.value, entry.valueType),
            createdByClerkUserId: request.userId ?? null,
            updatedByClerkUserId: request.userId ?? null,
          },
          update: {
            value: body.value as Prisma.InputJsonValue,
            enabled: deriveEnabledMirror(body.value, entry.valueType),
            updatedByClerkUserId: request.userId ?? null,
          },
        });

        if (entry.audit) {
          await recordAuditEvent({
            prisma,
            orgId: request.org.id,
            userId: request.userId ?? null,
            action: "feature_toggle.flipped",
            entityType: "feature_toggle",
            entityId: key,
            metadata: {
              key,
              previousValue,
              newValue: body.value,
              scope: "org",
            },
          });
        }

        return reply.send({ key, value: body.value, source: "orgOverride" });
      },
    );

    // DELETE — revert to default by removing the per-org override row.
    app.delete<{ Params: { key: string } }>(
      "/api/v1/feature-toggles/:key",
      { preHandler: requireRole("Owner") },
      async (request, reply) => {
        const { key } = request.params;
        if (!isToggleKey(key)) {
          return reply.code(404).send({
            error: "UNKNOWN_TOGGLE",
            message: `Unknown toggle key: ${key}`,
          });
        }
        const entry = entryFor(key);

        if (entry.legacyColumn) {
          return reply.code(409).send({
            error: "USE_LEGACY_ROUTE",
            message:
              `Toggle ${key} is migrated from OrganizationSettings.${entry.legacyColumn}; ` +
              `revert via the existing /api/v1/settings/* route until Phase 2 cuts over.`,
            legacyColumn: entry.legacyColumn,
          });
        }

        const existing = await prisma.featureToggleOverride.findUnique({
          where: { orgId_key: { orgId: request.org.id, key } },
        });
        if (!existing) {
          return reply.code(204).send();
        }

        await prisma.featureToggleOverride.delete({
          where: { orgId_key: { orgId: request.org.id, key } },
        });

        if (entry.audit) {
          await recordAuditEvent({
            prisma,
            orgId: request.org.id,
            userId: request.userId ?? null,
            action: "feature_toggle.flipped",
            entityType: "feature_toggle",
            entityId: key,
            metadata: {
              key,
              previousValue: existing.value,
              newValue: null,
              scope: "org",
            },
          });
        }

        return reply.code(204).send();
      },
    );
  });
}
