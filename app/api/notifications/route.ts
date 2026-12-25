import { auth } from "@/lib/auth";
import type { SessionMembership } from "@/lib/auth/types";
import { db } from "@/lib/db";
import { STAFF_UP } from "@/lib/rbac/nav";
import type { Prisma, Role } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";

const ADMINS: Role[] = ["ADMIN", "OWNER"];

function getActiveMembership(memberships: SessionMembership[]): SessionMembership | undefined {
  return memberships.find((m) => m.status === "ACTIVE");
}

/** This person's notices: their own and the church's, less those they cannot act on. */
function visibleTo(
  userId: string,
  { churchId, roles }: SessionMembership,
): Prisma.NotificationWhereInput & { churchId: string } {
  const hidden = [
    ...(roles.some((role) => STAFF_UP.includes(role)) ? [] : ["refund_failed"]),
    // Only they can change the key.
    ...(roles.some((role) => ADMINS.includes(role)) ? [] : ["stripe_key_refused"]),
  ];
  return { churchId, OR: [{ userId }, { userId: null }], type: { notIn: hidden } };
}

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const activeMembership = getActiveMembership(session.user.memberships ?? []);
  if (!activeMembership) {
    return NextResponse.json({ error: "No active membership" }, { status: 403 });
  }

  const notifications = await db.notification.findMany({
    where: visibleTo(session.user.id, activeMembership),
    orderBy: { createdAt: "desc" },
    take: 10,
    select: {
      id: true,
      type: true,
      body: true,
      link: true,
      readAt: true,
      createdAt: true,
      reads: { where: { userId: session.user.id }, select: { readAt: true } },
    },
  });

  const mine = notifications.map(({ reads, ...n }) => ({
    ...n,
    readAt: (n.readAt ?? reads[0]?.readAt)?.toISOString() ?? null,
    createdAt: n.createdAt.toISOString(),
  }));

  return NextResponse.json({
    unread: mine.filter((n) => n.readAt === null).length,
    notifications: mine,
  });
}

export async function PATCH(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const activeMembership = getActiveMembership(session.user.memberships ?? []);
  if (!activeMembership) {
    return NextResponse.json({ error: "No active membership" }, { status: 403 });
  }

  const body = (await req.json().catch(() => null)) as { id?: string; all?: boolean } | null;
  if (!body) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const userId = session.user.id;
  const one = typeof body.id === "string" && body.id ? body.id : null;
  if (body.all !== true && !one) {
    return NextResponse.json({ error: "Provide id or all:true" }, { status: 400 });
  }

  const unread = await db.notification.findMany({
    where: {
      ...visibleTo(userId, activeMembership),
      ...(body.all !== true && { id: one as string }),
      readAt: null,
      reads: { none: { userId } },
    },
    select: { id: true },
  });
  await db.notificationRead.createMany({
    data: unread.map(({ id }) => ({ notificationId: id, userId })),
    skipDuplicates: true,
  });
  return NextResponse.json({ success: true });
}
