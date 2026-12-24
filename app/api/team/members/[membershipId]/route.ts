import { auth } from "@/lib/auth";
import type { SessionMembership } from "@/lib/auth/types";
import { db } from "@/lib/db";
import { can } from "@/lib/rbac/can";
import { OwnerRuleError, keepingAnOwner } from "@/lib/team/owners";
import type { Role } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";

interface RouteContext {
  params: Promise<{ membershipId: string }>;
}

export async function PATCH(req: NextRequest, context: RouteContext) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const membership = session.user.memberships?.find(
    (m: SessionMembership) => m.status === "ACTIVE",
  );
  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { membershipId } = await context.params;

  const result = await can("member.update", {
    userId: session.user.id,
    churchId: membership.churchId,
    roles: membership.roles,
    targetMembershipId: membershipId,
  });
  if (!result.allowed) {
    return NextResponse.json({ error: result.reason ?? "Forbidden" }, { status: 403 });
  }

  const body = (await req.json().catch(() => null)) as { roles?: Role[] } | null;
  if (!body?.roles || !Array.isArray(body.roles) || body.roles.length === 0) {
    return NextResponse.json({ error: "roles array is required" }, { status: 400 });
  }

  const validRoles: Role[] = ["OWNER", "ADMIN", "STAFF", "COOK", "DRIVER", "VIEWER"];
  if (!body.roles.every((r) => validRoles.includes(r))) {
    return NextResponse.json({ error: "Invalid role value" }, { status: 400 });
  }

  if (body.roles.includes("OWNER") && !membership.roles.includes("OWNER")) {
    return NextResponse.json(
      { error: "Only an owner can make someone an owner." },
      { status: 403 },
    );
  }

  const target = await (db.membership.findFirst as PrismaBypass)({
    where: { id: membershipId, churchId: membership.churchId },
    _bypassTenancyCheck: true,
  });
  if (!target) {
    return NextResponse.json({ error: "Membership not found" }, { status: 404 });
  }

  return keepingAnOwner(membership.churchId, membershipId, membership.roles, (tx) =>
    tx.membership.update({
      where: { id: membershipId, churchId: membership.churchId },
      data: { roles: body.roles },
      select: {
        id: true,
        roles: true,
        status: true,
        user: { select: { id: true, name: true, email: true, image: true } },
      },
    }),
  ).then((updated) => NextResponse.json(updated), ownerRuleResponse);
}

/** A refusal by the owner rules; anything else is a real failure. */
function ownerRuleResponse(err: unknown): NextResponse {
  if (!(err instanceof OwnerRuleError)) throw err;
  return NextResponse.json({ error: err.message }, { status: err.status });
}

export async function DELETE(_req: NextRequest, context: RouteContext) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const membership = session.user.memberships?.find(
    (m: SessionMembership) => m.status === "ACTIVE",
  );
  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { membershipId } = await context.params;

  const result = await can("member.remove", {
    userId: session.user.id,
    churchId: membership.churchId,
    roles: membership.roles,
    targetMembershipId: membershipId,
  });
  if (!result.allowed) {
    return NextResponse.json({ error: result.reason ?? "Forbidden" }, { status: 403 });
  }

  const target = await (db.membership.findFirst as PrismaBypass)({
    where: { id: membershipId, churchId: membership.churchId },
    _bypassTenancyCheck: true,
  });
  if (!target) {
    return NextResponse.json({ error: "Membership not found" }, { status: 404 });
  }

  if (target.userId === session.user.id) {
    return NextResponse.json({ error: "You cannot remove yourself" }, { status: 422 });
  }

  return keepingAnOwner(membership.churchId, membershipId, membership.roles, (tx) =>
    tx.membership.update({
      where: { id: membershipId, churchId: membership.churchId },
      data: { status: "REMOVED" },
    }),
  ).then(() => new NextResponse(null, { status: 204 }), ownerRuleResponse);
}
