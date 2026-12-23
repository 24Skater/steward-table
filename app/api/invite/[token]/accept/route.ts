import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { refusalFor } from "@/lib/platform/church-access";
import type { Invitation, Membership } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";

const refuse = (error: string, status: number) => NextResponse.json({ error }, { status });

/** Why this person may not use this invitation, or null when they may. */
function unusable(invitation: Invitation, email: string | null | undefined): NextResponse | null {
  if (email?.toLowerCase() !== invitation.email.toLowerCase()) {
    return refuse(
      "This invitation was sent to a different email address. Sign out and sign in with that address.",
      403,
    );
  }
  if (invitation.status === "ACCEPTED") return refuse("Invitation already accepted", 409);
  if (invitation.status !== "PENDING") {
    return refuse("This invitation was withdrawn. Ask your church admin for a new one.", 410);
  }
  if (invitation.expiresAt < new Date()) return refuse("Invitation has expired", 410);
  return null;
}

/** An invitation never changes an active member, or undoes a later removal. */
function blockedBy(existing: Membership, invitation: Invitation): NextResponse | null {
  if (existing.status === "ACTIVE") {
    return refuse(
      `You are already a member of this church (${existing.roles.join(", ")}). To change your role, ask an administrator to edit it on the Team page.`,
      409,
    );
  }
  if (invitation.createdAt <= existing.updatedAt) {
    return refuse(
      "Your membership changed after this invitation was sent. Ask an administrator to revoke it and send a new one.",
      410,
    );
  }
  return null;
}

/** Only an owner's invitation may bring a former owner back with another role. */
async function lowersAnOwner(existing: Membership, { churchId, sentById }: Invitation) {
  if (!existing.roles.includes("OWNER")) return false;
  const sender = await db.membership.findFirst({
    where: { churchId, userId: sentById, status: "ACTIVE" },
  });
  return !sender?.roles.includes("OWNER");
}

/** False when another request used the invitation first. */
function join(userId: string, { token, churchId, role }: Invitation): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const claimed = await tx.invitation.updateMany({
      where: { token, churchId, status: "PENDING", expiresAt: { gt: new Date() } },
      data: { status: "ACCEPTED", acceptedAt: new Date() },
    });
    if (claimed.count === 0) return false;

    const membership = { roles: [role], status: "ACTIVE" as const };
    await tx.membership.upsert({
      where: { userId_churchId: { userId, churchId } },
      create: { userId, churchId, ...membership },
      update: membership,
    });
    return true;
  });
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return refuse("Unauthenticated", 401);

  const { token } = await params;

  const invitation = await (db.invitation.findUnique as PrismaBypass)({
    where: { token },
    // Safe to bypass: an invitation token is unique and unguessable, so it
    // identifies exactly one row on its own. The church it belongs to is a
    // result of this lookup, not an input to it — there is no churchId to
    // scope by until the token has been resolved.
    _bypassTenancyCheck: true,
  });
  if (!invitation) return refuse("Invitation not found", 404);

  const reason = unusable(invitation, session.user.email);
  if (reason) return reason;

  const refusal = await refusalFor(invitation.churchId, req.method);
  if (refusal) return refusal;

  const existing = await db.membership.findFirst({
    where: { userId: session.user.id, churchId: invitation.churchId },
  });
  const blocked = existing && blockedBy(existing, invitation);
  if (blocked) return blocked;
  if (existing && (await lowersAnOwner(existing, invitation))) {
    return refuse(
      "You were an owner of this church. Ask a current owner to send you a new invitation.",
      403,
    );
  }

  if (!(await join(session.user.id, invitation))) {
    return refuse("Invitation already accepted", 409);
  }
  return NextResponse.json({ success: true });
}
