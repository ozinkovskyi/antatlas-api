import type { PrismaClient } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { createLogger } from "@antatlas/shared";

const logger = createLogger("audit");

// A7 — write helper for OrgAuditEvent.
//
// Goals:
// - Tiny call surface: every mutation site can wire one line.
// - Best-effort (logs but never throws): an audit-row write failure must
//   NEVER fail the underlying user action. The reviewer/operator using
//   the dashboard cares about Slack URL persistence, not whether the
//   audit row landed. Loss of an occasional audit event is acceptable;
//   loss of the user's mutation is not.
// - Stable action vocabulary: callers pass a dotted string (e.g.
//   `settings.slack.updated`). Not enforced at the type level — too
//   churn-y to maintain a union as Tier B/C add events — but documented
//   so the UI can group by prefix.

export interface RecordAuditEventInput {
  prisma: PrismaClient;
  orgId: string;
  userId: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
}

export async function recordAuditEvent(input: RecordAuditEventInput): Promise<void> {
  try {
    await input.prisma.orgAuditEvent.create({
      data: {
        orgId: input.orgId,
        userId: input.userId,
        action: input.action,
        entityType: input.entityType ?? null,
        entityId: input.entityId ?? null,
        // Prisma's JSON column needs the sentinel `Prisma.JsonNull` for an
        // explicit null write (regular `null` makes the field a DB NULL,
        // which is what we actually want for "no metadata").
        metadata: input.metadata
          ? (input.metadata as Prisma.InputJsonValue)
          : Prisma.JsonNull,
      },
    });
  } catch (err) {
    // Best-effort. Log via the structured logger (REDACT_PATHS applies) —
    // never throw, see file header. ATL-048 swap from console.warn.
    logger.warn(
      {
        orgId: input.orgId,
        action: input.action,
        err,
      },
      "audit.write_failed",
    );
  }
}
