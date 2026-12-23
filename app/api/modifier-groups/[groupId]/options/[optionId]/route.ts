import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { membershipFor } from "@/lib/platform/church-access";
import { can } from "@/lib/rbac/can";
import { type NextRequest, NextResponse } from "next/server";

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ groupId: string; optionId: string }> },
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const { groupId, optionId } = await params;

  const group = await db.modifierGroup.findUnique({
    where: { id: groupId },
    select: { churchId: true },
    ...({ _bypassTenancyCheck: true } as object),
  });
  if (!group) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const membership = await membershipFor(session.user.memberships, group.churchId, req.method);
  if (membership instanceof Response) return membership;
  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const result = await can("catalog.edit", {
    userId: session.user.id,
    churchId: group.churchId,
    roles: membership.roles,
  });
  if (!result.allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const option = await db.modifierOption.findFirst({
    where: { id: optionId, groupId },
    ...({ _bypassTenancyCheck: true } as object),
  });
  if (!option) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  await db.modifierOption.delete({
    where: { id: optionId },
    ...({ _bypassTenancyCheck: true } as object),
  });

  return new NextResponse(null, { status: 204 });
}
