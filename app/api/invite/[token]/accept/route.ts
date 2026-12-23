import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { refusalFor } from "@/lib/platform/church-access";
import { type NextRequest, NextResponse } from "next/server";

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const { token } = await params;

  const invitation = await (db.invitation.findUnique as PrismaBypass)({
    where: { token },
    // Safe to bypass: an invitation token is unique and unguessable, so it
    // identifies exactly one row on its own. The church it belongs to is a
    // result of this lookup, not an input to it — there is no churchId to
    // scope by until the token has been resolved.
    _bypassTenancyCheck: true,
  });

  if (!invitation) {
    return NextResponse.json({ error: "Invitation not found" }, { status: 404 });
  }

  if (new Date(invitation.expiresAt) < new Date()) {
    return NextResponse.json({ error: "Invitation has expired" }, { status: 410 });
  }

  if (invitation.status === "ACCEPTED") {
    return NextResponse.json({ error: "Invitation already accepted" }, { status: 409 });
  }

  const refusal = await refusalFor(invitation.churchId, req.method);
  if (refusal) return refusal;

  const existing = await (db.membership.findFirst as PrismaBypass)({
    where: { userId: session.user.id, churchId: invitation.churchId },
    _bypassTenancyCheck: true,
  });

  if (existing?.status === "ACTIVE") {
    return NextResponse.json({ error: "You are already a member of this church" }, { status: 409 });
  }

  await db.$transaction(async (tx) => {
    await (tx.membership.create as PrismaBypass)({
      data: {
        userId: session.user.id,
        churchId: invitation.churchId,
        roles: [invitation.role],
        status: "ACTIVE",
      },
    });

    await (tx.invitation.update as PrismaBypass)({
      where: { token },
      data: {
        status: "ACCEPTED",
        acceptedAt: new Date(),
      },
      _bypassTenancyCheck: true,
    });
  });

  return NextResponse.json({ success: true });
}
