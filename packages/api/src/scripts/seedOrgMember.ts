// Dev-only seed for local multi-user testing. Bypasses the Clerk
// webhook (which can't reach localhost without ngrok) by directly
// upserting an `OrganizationMember` row for an existing Clerk user.
//
// Use case: you've signed up a second Clerk user locally (different
// email, incognito browser) and want them to land inside your AntAtlas
// org as a Viewer so you can exercise the role flow (promote, demote,
// remove, audit).
//
// Usage:
//   pnpm seed:org-member <email> [--role <Owner|Approver|Viewer>] [--org <orgId>]
//
// Defaults:
//   --role  Viewer    (matches the Clerk-webhook B15 mapping for basic_member)
//   --org   resolved automatically when exactly one AntAtlas Org has a
//           non-null clerkOrgId (i.e. one linked org in this local DB).
//           If multiple orgs are linked, --org is required.
//
// Safety:
//   - Refuses to run when NODE_ENV=production.
//   - Idempotent: upserts on the @@unique([orgId, clerkUserId]) constraint;
//     re-running with the same args just updates the role (and clears
//     deactivatedAt so a soft-deleted member can be re-activated for testing).
//   - Records an `org.member.seeded` audit event for traceability.

import { PrismaClient } from "@prisma/client";
import { clerkClient } from "@clerk/fastify";
import { OrgMemberRoleSchema, type OrgMemberRole } from "@antatlas/shared";

interface Args {
  email: string;
  role: OrgMemberRole;
  orgId?: string;
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  let role: OrgMemberRole = "Viewer";
  let orgId: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--role") {
      const next = argv[++i];
      if (!next) throw new Error("--role requires a value");
      role = OrgMemberRoleSchema.parse(next);
    } else if (arg === "--org") {
      orgId = argv[++i];
      if (!orgId) throw new Error("--org requires a value");
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) {
    throw new Error(
      "Usage: pnpm seed:org-member <email> [--role Owner|Approver|Viewer] [--org <orgId>]",
    );
  }
  return { email: positional[0]!, role, orgId };
}

async function main() {
  if (process.env.NODE_ENV === "production") {
    console.error("Refusing to run seed script in production.");
    process.exit(2);
  }

  const secret = process.env.CLERK_SECRET_KEY;
  if (!secret) {
    console.error("CLERK_SECRET_KEY is not set — needed to look up Clerk users by email.");
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  const prisma = new PrismaClient();

  try {
    // 1) Find the Clerk user by email. Clerk's API expects an array.
    // `clerkClient` from @clerk/fastify reads CLERK_SECRET_KEY from env at
    // first call — no explicit initialization needed.
    const { data: users } = await clerkClient.users.getUserList({
      emailAddress: [args.email],
      limit: 5,
    });
    if (users.length === 0) {
      console.error(`No Clerk user found with email ${args.email}.`);
      console.error("Sign them up via the UI first (incognito browser), then re-run this script.");
      process.exit(1);
    }
    if (users.length > 1) {
      console.error(`Ambiguous: ${users.length} Clerk users match ${args.email}.`);
      process.exit(1);
    }
    const user = users[0]!;
    const clerkUserId = user.id;
    const displayName =
      [user.firstName, user.lastName].filter(Boolean).join(" ").trim() ||
      user.username ||
      args.email;

    // 2) Resolve AntAtlas Org. Either explicit --org or the single linked one.
    let org: { id: string; name: string; clerkOrgId: string | null } | null;
    if (args.orgId) {
      org = await prisma.organization.findUnique({
        where: { id: args.orgId },
        select: { id: true, name: true, clerkOrgId: true },
      });
      if (!org) {
        console.error(`No AntAtlas Org with id ${args.orgId}.`);
        process.exit(1);
      }
    } else {
      const linked = await prisma.organization.findMany({
        where: { clerkOrgId: { not: null } },
        select: { id: true, name: true, clerkOrgId: true },
      });
      if (linked.length === 0) {
        console.error(
          "No AntAtlas Org has a clerkOrgId set. Either:",
          "\n  - Link one via Settings → Clerk organization in the UI, OR",
          "\n  - Pass --org <orgId> explicitly.",
        );
        process.exit(1);
      }
      if (linked.length > 1) {
        console.error(`${linked.length} AntAtlas Orgs are linked to Clerk. Pass --org explicitly:`);
        for (const candidate of linked) {
          console.error(`  ${candidate.id}  ${candidate.name}  (clerkOrgId=${candidate.clerkOrgId})`);
        }
        process.exit(1);
      }
      org = linked[0]!;
    }

    // 3) Upsert the membership row. Clear `deactivatedAt` so re-running
    // re-activates a soft-deleted test user.
    const existing = await prisma.organizationMember.findUnique({
      where: {
        orgId_clerkUserId: { orgId: org.id, clerkUserId },
      },
      select: { id: true, role: true, deactivatedAt: true },
    });

    const row = await prisma.organizationMember.upsert({
      where: {
        orgId_clerkUserId: { orgId: org.id, clerkUserId },
      },
      update: {
        role: args.role,
        deactivatedAt: null,
      },
      create: {
        orgId: org.id,
        clerkUserId,
        role: args.role,
      },
      select: { id: true, role: true, joinedAt: true, deactivatedAt: true },
    });

    // 4) Audit row so the Settings → Recent Activity panel surfaces this
    // for traceability (you can see "vlad seeded bob as Viewer at 18:42").
    // Best-effort; orgAuditEvent table might be missing on a partial schema.
    //
    // Actor (userId field on OrgAuditEvent) is the ORG OWNER, not the
    // seeded user. Before 2026-05-27 we wrote userId=clerkUserId of the
    // target, which surfaced as "by Anton seeded Anton" — misleading.
    // Seed is a local dev tool; the operator running it is typically the
    // org's Owner, so attribute to the Owner. Target user lives in
    // metadata.{email,displayName} for the UI to surface separately.
    const owner = await prisma.organizationMember.findFirst({
      where: { orgId: org.id, role: "Owner", deactivatedAt: null },
      orderBy: { joinedAt: "asc" },
      select: { clerkUserId: true },
    });
    try {
      await prisma.orgAuditEvent.create({
        data: {
          orgId: org.id,
          userId: owner?.clerkUserId ?? null,
          action: "org.member.seeded",
          entityType: "organization_member",
          entityId: row.id,
          metadata: {
            targetClerkUserId: clerkUserId,
            email: args.email,
            displayName,
            role: args.role,
            seedSource: "scripts/seedOrgMember.ts",
            previousState: existing
              ? {
                  role: existing.role,
                  wasDeactivated: existing.deactivatedAt !== null,
                }
              : null,
          },
        },
      });
    } catch (err) {
      console.warn("Audit write failed (continuing):", err instanceof Error ? err.message : err);
    }

    console.log(
      JSON.stringify(
        {
          action: existing ? "updated" : "created",
          member: {
            id: row.id,
            orgId: org.id,
            orgName: org.name,
            clerkUserId,
            email: args.email,
            displayName,
            role: row.role,
            joinedAt: row.joinedAt,
          },
        },
        null,
        2,
      ),
    );

    console.log(
      `\n${existing ? "Updated" : "Seeded"} ${displayName} (${args.email}) as ${args.role} in "${org.name}".\n` +
        `Open the app in an incognito browser, log in as ${args.email}, and confirm:\n` +
        `  • TopBar shows the "${args.role}" chip\n` +
        `  • Settings → Members lists this row\n` +
        (args.role === "Viewer"
          ? `  • Proposals show the "Read-only" hint instead of Approve\n`
          : ""),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("seed-org-member failed:", err instanceof Error ? err.stack : err);
  process.exit(1);
});
